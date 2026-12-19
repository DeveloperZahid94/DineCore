import { Router, type CookieOptions, type Request, type Response } from 'express';
import { ipKey, limiter } from '../../common/rate-limit';
import {
  acceptInviteSchema,
  changePasswordSchema,
  forgotPasswordRequestSchema,
  loginRequestSchema,
  registerRequestSchema,
  resetPasswordRequestSchema,
} from '@dinecore/contracts';
import { validateBody } from '../../common/middleware/validate';
import { verifyStaffToken } from '../../common/middleware/authenticate';
import { requireTrustedOrigin } from '../../common/middleware/trusted-origin';
import { hashPassword } from '../../common/security/passwords';
import { hashToken, newOpaqueToken, type TokenService } from '../../common/security/tokens';
import { requestMeta } from '../../common/http';
import { AppError } from '../../common/errors';
import type { Database } from '../../infrastructure/database/db';
import type { Mailer } from '../../infrastructure/mail/mailer';
import type { AuthService, ClientMeta, IssuedSession } from './auth.service';
import type { SessionGuard } from '../../common/security/session-guard';

const COOKIE = 'dc_rt';
const COOKIE_PATH = '/api/v1/auth';

export interface AuthRouteOptions {
  corsOrigins: string[];
  secureCookies: boolean;
  staffAppUrl: string;
  /** Attempts per account (IP + email) per 15 minutes; one IP gets ten times that. */
  credentialLimit: number;
  /** Told at once when a sign-in ends here (other servers hear it through the outbox). */
  sessions?: SessionGuard;
}

export function authRoutes(auth: AuthService, db: Database, mailer: Mailer, tokens: TokenService, opts: AuthRouteOptions) {
  const router = Router();

  // Brute-force protection on credential endpoints. Keyed per account (IP + email, or
  // IP + token), so a whole restaurant behind one Wi-Fi address is not locked out at a
  // shift change; a looser per-IP ceiling still stops one address trying many accounts.
  const message = 'Too many attempts. Please wait a few minutes.';
  const perIp = limiter({ windowMinutes: 15, limit: opts.credentialLimit * 10, message });
  const subject = (req: Request) =>
    String(req.body?.email ?? req.body?.token ?? req.params['token'] ?? '').trim().toLowerCase().slice(0, 200);
  const perAccount = limiter({ windowMinutes: 15, limit: opts.credentialLimit, message, key: (req) => `${ipKey(req)}|${subject(req)}` });
  const credentialLimiter = [perIp, perAccount];
  // Signed in already: one counter per access token (the current password is what is being guessed).
  const changePasswordLimiter = [
    perIp,
    limiter({
      windowMinutes: 15, limit: opts.credentialLimit, message,
      key: (req) => `${ipKey(req)}|${hashToken(String(req.headers.authorization ?? '')).slice(0, 32)}`,
    }),
  ];
  // Invitation links are opened (and re-opened) more often than passwords are typed.
  const invitePreviewLimiter = limiter({ windowMinutes: 15, limit: opts.credentialLimit * 5, message });

  const cookieOptions = (expires?: Date): CookieOptions => ({
    httpOnly: true,
    secure: opts.secureCookies,
    sameSite: 'strict',
    path: COOKIE_PATH,
    ...(expires ? { expires } : {}),
  });

  const meta = (req: Request): ClientMeta => ({ ...requestMeta(req), userAgent: req.headers['user-agent'] });

  const send = (res: Response, session: IssuedSession, status = 200) => {
    res.cookie(COOKIE, session.refreshToken, cookieOptions(session.refreshExpires));
    res.setHeader('Cache-Control', 'no-store');
    res.status(status).json(session.body);
  };

  const cookieGuard = requireTrustedOrigin(opts.corsOrigins);

  router.post('/register', ...credentialLimiter, validateBody(registerRequestSchema), async (req, res) => {
    send(res, await auth.register(req.body, meta(req)), 201);
  });

  router.post('/login', ...credentialLimiter, validateBody(loginRequestSchema), async (req, res) => {
    const session = await auth.login(req.body, meta(req));
    // "Sign in here instead" ended another sign-in: do not trust remembered answers for it.
    if (req.body.replace) opts.sessions?.forgetActive();
    send(res, session);
  });

  router.post('/refresh', cookieGuard, async (req, res) => {
    try {
      send(res, await auth.refresh(req.cookies?.[COOKIE], meta(req)));
    } catch (err) {
      res.clearCookie(COOKIE, cookieOptions());
      throw err;
    }
  });

  router.post('/logout', cookieGuard, async (req, res) => {
    const sid = await auth.logout(req.cookies?.[COOKIE], meta(req));
    if (sid) opts.sessions?.ended(sid, 'logout');
    res.clearCookie(COOKIE, cookieOptions());
    res.status(204).end();
  });

  // ---- Password reset (identical response whether or not the account exists)
  router.post('/forgot-password', ...credentialLimiter, validateBody(forgotPasswordRequestSchema), async (req, res) => {
    const { token, hash } = newOpaqueToken();
    const rows = await db.system(requestMeta(req), (q) =>
      q<{ user_id: string; full_name: string; email: string }>('SELECT * FROM sys.auth_request_password_reset($1, $2, $3)', [
        req.body.email,
        hash,
        new Date(Date.now() + 30 * 60 * 1000),
      ]),
    );
    if (rows[0]) {
      void mailer.passwordReset(rows[0].email, {
        name: rows[0].full_name,
        url: `${opts.staffAppUrl}/reset-password?token=${token}`,
      });
    }
    res.status(202).json({ message: 'If that email is registered, a reset link is on its way.' });
  });

  router.post('/reset-password', ...credentialLimiter, validateBody(resetPasswordRequestSchema), async (req, res) => {
    const passwordHash = await hashPassword(req.body.password);
    await db.system(requestMeta(req), (q) => q('SELECT sys.auth_reset_password($1, $2)', [hashToken(req.body.token), passwordHash]));
    res.status(204).end();
  });

  // ---- Change password (signed in). Works with a temporary password too, which
  // is why it lives here, outside the authenticate() middleware that blocks those.
  // Outside `authenticate` (a temporary password must be replaceable), but the same check:
  // a token whose sign-in has ended cannot change the password or open a new session.
  router.post('/change-password', ...changePasswordLimiter, validateBody(changePasswordSchema), async (req, res) => {
    const { userId } = await verifyStaffToken(tokens, opts.sessions, req.headers.authorization);
    send(res, await auth.changePassword(userId, req.body.currentPassword, req.body.newPassword, meta(req)));
  });

  // ---- Staff invitations
  router.get('/invites/:token', invitePreviewLimiter, async (req, res) => {
    const token = String(req.params['token'] ?? '');
    if (token.length < 20 || token.length > 200) throw AppError.notFound('This invitation is invalid or has expired');
    const [row] = await db.system(requestMeta(req), (q) =>
      q<{ email: string; full_name: string; tenant_name: string; role_name: string }>('SELECT * FROM sys.auth_invite_preview($1)', [
        hashToken(token),
      ]),
    );
    if (!row) throw AppError.notFound('This invitation is invalid or has expired');
    res.json({ email: row.email, fullName: row.full_name, restaurantName: row.tenant_name, roleName: row.role_name });
  });

  router.post('/invites/accept', ...credentialLimiter, validateBody(acceptInviteSchema), async (req, res) => {
    const passwordHash = await hashPassword(req.body.password);
    send(res, await auth.acceptInvite(hashToken(req.body.token), passwordHash, meta(req)), 201);
  });

  return router;
}
