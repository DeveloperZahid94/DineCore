import type {
  LoginRequest,
  RegisterRequest,
  SessionResponse,
  SessionUser,
} from '@dinecore/contracts';
import { sessionUserSchema } from '@dinecore/contracts';
import { AppError } from '../../common/errors';
import { describeDevice } from '../../common/device';
import { hashPassword, verifyPassword } from '../../common/security/passwords';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  REFRESH_TOKEN_TTL_MS,
  hashToken,
  newOpaqueToken,
  type TokenService,
} from '../../common/security/tokens';
import type { Database } from '../../infrastructure/database/db';

export interface ClientMeta {
  requestId: string;
  ip?: string;
  userAgent?: string;
}

interface ClaimsRow {
  user_id: string;
  tenant_id: string;
  email: string;
  full_name: string;
  role_code: string;
  permissions: string[];
  all_branches: boolean;
  branch_ids: string[];
  tenant_name: string;
  tenant_status: string;
  must_change_password: boolean | null;
  session_id: string | null;
  idle_minutes: number | null;
  pages: string[] | null;
}

const toSessionUser = (r: ClaimsRow): SessionUser =>
  sessionUserSchema.parse({
    id: r.user_id,
    tenantId: r.tenant_id,
    email: r.email,
    fullName: r.full_name,
    role: r.role_code,
    permissions: r.permissions,
    allBranches: r.all_branches,
    branchIds: r.branch_ids,
    tenantName: r.tenant_name,
    tenantStatus: r.tenant_status,
    mustChangePassword: r.must_change_password === true,
    sessionId: r.session_id ?? null,
    idleMinutes: r.idle_minutes ?? null,
    pages: r.pages ?? null,
  });

/** 409 naming the other device (only ever sent after the right password). */
function sessionActive(detail: string | undefined): AppError {
  let info: { device?: string | null; lastSeen?: string } = {};
  try {
    info = JSON.parse(detail ?? '{}');
  } catch {
    // keep the generic answer
  }
  return new AppError(409, 'session_active', 'This account is already signed in on another device.', [
    { path: 'device', message: describeDevice(info.device) },
    { path: 'lastSeen', message: info.lastSeen ? new Date(info.lastSeen).toISOString() : '' },
  ]);
}

const INVALID_LOGIN = () =>
  new AppError(401, 'invalid_credentials', 'Incorrect email or password');

/** A session = short-lived access token (response body) + refresh token (httpOnly cookie). */
export interface IssuedSession {
  body: SessionResponse;
  refreshToken: string;
  refreshExpires: Date;
}

export class AuthService {
  constructor(
    private readonly db: Database,
    private readonly tokens: TokenService,
  ) {}

  async register(
    input: RegisterRequest,
    meta: ClientMeta,
  ): Promise<IssuedSession> {
    const passwordHash = await hashPassword(input.password);
    const refresh = newOpaqueToken();
    const expires = new Date(Date.now() + REFRESH_TOKEN_TTL_MS);

    // Register and open the first session in ONE transaction.
    const claims = await this.db.system(meta, async (q) => {
      const [created] = await q<{ user_id: string }>(
        'SELECT * FROM sys.auth_register_tenant($1, $2, $3, $4, $5, $6, $7, $8, $9)',
        [
          input.restaurantName,
          input.slug,
          input.currency,
          input.ownerName,
          input.email,
          passwordHash,
          input.branchName,
          input.timezone,
          meta.ip ?? null,
        ],
      );
      return q<ClaimsRow>(
        'SELECT * FROM sys.auth_login_complete($1, true, $2, $3, $4, $5)',
        [
          created.user_id,
          refresh.hash,
          expires,
          meta.ip ?? null,
          meta.userAgent ?? null,
        ],
      );
    });
    return this.issue(claims[0], refresh.token, expires);
  }

  async login(input: LoginRequest, meta: ClientMeta): Promise<IssuedSession> {
    const [account] = await this.db.system(meta, (q) =>
      q<{
        user_id: string;
        password_hash: string | null;
        user_status: string;
        locked_until: Date | null;
      }>('SELECT * FROM sys.auth_login_lookup($1)', [input.email]),
    );

    // Always run Argon2 (dummy hash for unknown emails) so timing is uniform.
    const ok = await verifyPassword(account?.password_hash, input.password);
    if (!account) throw INVALID_LOGIN();

    const refresh = newOpaqueToken();
    const expires = new Date(Date.now() + REFRESH_TOKEN_TTL_MS);
    let rows: ClaimsRow[];
    try {
      rows = await this.db.system(meta, (q) =>
        q<ClaimsRow>(
          'SELECT * FROM sys.auth_login_complete($1, $2, $3, $4, $5, $6, $7)',
          [
            account.user_id,
            ok,
            ok ? refresh.hash : null,
            ok ? expires : null,
            meta.ip ?? null,
            meta.userAgent ?? null,
            input.replace === true,
          ],
        ),
      );
    } catch (err) {
      const e = err as { code?: string; hint?: string; detail?: string };
      // Signed in on another device: the app asks "sign in here instead?" and retries with replace.
      if (e.code === 'DC409' && e.hint === 'session_active') throw sessionActive(e.detail);
      // Expired temporary password / ended membership: the password was right, so say why.
      if (e.code === 'DC401' && e.hint !== 'temp_password_expired') throw INVALID_LOGIN(); // locked / disabled: same message
      throw err;
    }
    if (!ok || rows.length === 0) throw INVALID_LOGIN();
    return this.issue(rows[0], refresh.token, expires);
  }

  async refresh(
    presentedToken: string | undefined,
    meta: ClientMeta,
  ): Promise<IssuedSession> {
    if (!presentedToken) throw AppError.unauthorized();
    const next = newOpaqueToken();
    const expires = new Date(Date.now() + REFRESH_TOKEN_TTL_MS);
    const rows = await this.db.system(meta, (q) =>
      q<ClaimsRow>(
        'SELECT * FROM sys.auth_rotate_session($1, $2, $3, $4, $5)',
        [
          hashToken(presentedToken),
          next.hash,
          expires,
          meta.ip ?? null,
          meta.userAgent ?? null,
        ],
      ),
    );
    if (rows.length === 0)
      throw AppError.unauthorized(
        'Your session has ended. Please sign in again.',
      );
    return this.issue(rows[0], next.token, expires);
  }

  /** Accept a staff invitation and open the first session in one transaction. */
  async acceptInvite(tokenHash: Buffer, passwordHash: string, meta: ClientMeta): Promise<IssuedSession> {
    const refresh = newOpaqueToken();
    const expires = new Date(Date.now() + REFRESH_TOKEN_TTL_MS);
    const claims = await this.db.system(meta, async (q) => {
      const [row] = await q<{ user_id: string }>('SELECT sys.auth_accept_invite($1, $2) AS user_id', [tokenHash, passwordHash]);
      return q<ClaimsRow>('SELECT * FROM sys.auth_login_complete($1, true, $2, $3, $4, $5)', [
        row.user_id,
        refresh.hash,
        expires,
        meta.ip ?? null,
        meta.userAgent ?? null,
      ]);
    });
    if (!claims[0]) throw AppError.unauthorized();
    return this.issue(claims[0], refresh.token, expires);
  }

  /**
   * Change the signed-in user's password (also completes a temporary password).
   * Signs out every other session and returns a fresh one.
   */
  async changePassword(userId: string, currentPassword: string, newPassword: string, meta: ClientMeta): Promise<IssuedSession> {
    const [account] = await this.db.system(meta, (q) =>
      q<{ password_hash: string | null }>('SELECT * FROM sys.auth_password_lookup($1)', [userId]),
    );
    if (!account) throw AppError.unauthorized();
    if (!(await verifyPassword(account.password_hash, currentPassword))) {
      throw new AppError(400, 'wrong_password', 'Your current password is incorrect', [
        { path: 'currentPassword', message: 'Incorrect password' },
      ]);
    }
    if (await verifyPassword(account.password_hash, newPassword)) {
      throw new AppError(400, 'same_password', 'Choose a password different from your current one', [
        { path: 'newPassword', message: 'Must be different from the current password' },
      ]);
    }
    const passwordHash = await hashPassword(newPassword);
    const refresh = newOpaqueToken();
    const expires = new Date(Date.now() + REFRESH_TOKEN_TTL_MS);
    const [row] = await this.db.system(meta, (q) =>
      q<ClaimsRow>('SELECT * FROM sys.auth_change_password($1, $2, $3, $4, $5, $6)', [
        userId,
        passwordHash,
        refresh.hash,
        expires,
        meta.ip ?? null,
        meta.userAgent ?? null,
      ]),
    );
    if (!row) throw AppError.unauthorized();
    return this.issue(row, refresh.token, expires);
  }

  /** Ends the presented sign-in; returns its session id (null if unknown). */
  async logout(
    presentedToken: string | undefined,
    meta: ClientMeta,
  ): Promise<string | null> {
    if (!presentedToken) return null;
    const [row] = await this.db.system(meta, (q) =>
      q<{ sid: string | null }>('SELECT sys.auth_revoke_session($1) AS sid', [hashToken(presentedToken)]),
    );
    return row?.sid ?? null;
  }

  private async issue(
    row: ClaimsRow,
    refreshToken: string,
    refreshExpires: Date,
  ): Promise<IssuedSession> {
    const user = toSessionUser(row);
    return {
      body: {
        accessToken: await this.tokens.signAccessToken(user),
        expiresIn: ACCESS_TOKEN_TTL_SECONDS,
        user,
      },
      refreshToken,
      refreshExpires,
    };
  }
}
