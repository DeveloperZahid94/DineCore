import { createHash, randomBytes } from 'node:crypto';
import {
  SignJWT,
  jwtVerify,
  importPKCS8,
  importSPKI,
  type CryptoKey,
} from 'jose';
import type { SessionUser } from '@dinecore/contracts';

export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
export const REFRESH_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ISSUER = 'dinecore';
const AUDIENCE = 'dinecore-staff';
const PLATFORM_AUDIENCE = 'dinecore-platform';
export const PLATFORM_TOKEN_TTL_SECONDS = 10 * 60;
export const PLATFORM_REFRESH_TTL_MS = 8 * 60 * 60 * 1000;
const ALG = 'EdDSA';

/** What every authenticated staff request carries (from the verified JWT). */
export interface AuthContext {
  userId: string;
  tenantId: string;
  role: string;
  permissions: ReadonlySet<string>;
  allBranches: boolean;
  branchIds: readonly string[];
  /** Signed in with a temporary password: only /auth/change-password is allowed. */
  mustChangePassword: boolean;
  /** The sign-in this token belongs to (absent on tokens issued before V033). */
  sessionId?: string;
  /** Epoch seconds. */
  expiresAt: number;
}

export interface PlatformAuth {
  adminId: string;
  email: string;
  /** The sign-in (refresh-token family) behind the token: checked on every request. */
  sessionId: string;
  expiresAt: number;
}

export class TokenService {
  private constructor(
    private readonly privateKey: CryptoKey,
    private readonly publicKey: CryptoKey,
  ) {}

  static async create(
    privatePem: string,
    publicPem: string,
  ): Promise<TokenService> {
    return new TokenService(
      await importPKCS8(privatePem, ALG),
      await importSPKI(publicPem, ALG),
    );
  }

  signAccessToken(user: SessionUser): Promise<string> {
    return new SignJWT({
      tid: user.tenantId,
      role: user.role,
      perms: user.permissions,
      allb: user.allBranches,
      br: user.branchIds,
      ...(user.mustChangePassword ? { pwc: true } : {}),
      ...(user.sessionId ? { sid: user.sessionId } : {}),
    })
      .setProtectedHeader({ alg: ALG, typ: 'JWT' })
      .setSubject(user.id)
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .setExpirationTime(`${ACCESS_TOKEN_TTL_SECONDS}s`)
      .sign(this.privateKey);
  }

  async verifyAccessToken(token: string): Promise<AuthContext> {
    const { payload } = await jwtVerify(token, this.publicKey, {
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: [ALG], // never accept 'none' or a downgraded algorithm
    });
    if (typeof payload.sub !== 'string' || typeof payload['tid'] !== 'string') {
      throw new Error('Malformed token');
    }
    return {
      userId: payload.sub,
      tenantId: payload['tid'] as string,
      role: String(payload['role']),
      permissions: new Set(payload['perms'] as string[]),
      allBranches: payload['allb'] === true,
      branchIds: (payload['br'] as string[]) ?? [],
      mustChangePassword: payload['pwc'] === true,
      ...(typeof payload['sid'] === 'string' ? { sessionId: payload['sid'] } : {}),
      expiresAt: payload.exp ?? 0,
    };
  }

  /** Platform-admin tokens use a different audience: they can never be used as staff tokens (or vice versa). */
  signPlatformToken(admin: { id: string; email: string; sessionId: string }): Promise<string> {
    return new SignJWT({ email: admin.email, sid: admin.sessionId })
      .setProtectedHeader({ alg: ALG, typ: 'JWT' })
      .setSubject(admin.id)
      .setIssuer(ISSUER)
      .setAudience(PLATFORM_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime(`${PLATFORM_TOKEN_TTL_SECONDS}s`)
      .sign(this.privateKey);
  }

  async verifyPlatformToken(token: string): Promise<PlatformAuth> {
    const { payload } = await jwtVerify(token, this.publicKey, {
      issuer: ISSUER,
      audience: PLATFORM_AUDIENCE,
      algorithms: [ALG],
    });
    // A token without its sign-in cannot be checked against sign-out: refused.
    if (typeof payload.sub !== 'string' || typeof payload['sid'] !== 'string') throw new Error('Malformed token');
    return { adminId: payload.sub, email: String(payload['email']), sessionId: payload['sid'], expiresAt: payload.exp ?? 0 };
  }
}

/** Opaque refresh token for the cookie, and the SHA-256 hash the DB stores. */
export function newOpaqueToken(): { token: string; hash: Buffer } {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: hashToken(token) };
}

export const hashToken = (token: string): Buffer =>
  createHash('sha256').update(token).digest();
