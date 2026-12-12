import argon2 from 'argon2';

// Argon2id, above the OWASP minimum (m=19 MiB, t=2, p=1).
const OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 65_536,
  timeCost: 3,
  parallelism: 1,
} as const;

export const hashPassword = (password: string) =>
  argon2.hash(password, OPTIONS);

let dummyHash: Promise<string> | undefined;

/**
 * Verifies a password. When the account does not exist, pass `undefined`:
 * a dummy hash is verified instead so response timing does not reveal
 * whether an email is registered.
 */
export async function verifyPassword(
  hash: string | null | undefined,
  password: string,
): Promise<boolean> {
  if (!hash) {
    dummyHash ??= hashPassword('dinecore-timing-equaliser');
    await argon2.verify(await dummyHash, password).catch(() => false);
    return false;
  }
  return argon2.verify(hash, password).catch(() => false);
}
