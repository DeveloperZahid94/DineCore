import argon2 from 'argon2';

// Argon2id, above the OWASP minimum (m=19 MiB, t=2, p=1).
const OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 65_536,
  timeCost: 3,
  parallelism: 1,
} as const;

/**
 * Each hash or verify takes 64 MiB and a libuv thread for a few hundred ms. At most
 * two at once, so a burst of sign-ins cannot exhaust a small instance's memory or
 * starve file and DNS work that shares the same thread pool.
 */
const MAX_CONCURRENT = 2;
let active = 0;
const waiting: (() => void)[] = [];
async function slot<T>(work: () => Promise<T>): Promise<T> {
  while (active >= MAX_CONCURRENT) await new Promise<void>((resolve) => waiting.push(resolve));
  active++;
  try {
    return await work();
  } finally {
    active--;
    waiting.shift()?.();
  }
}

export const hashPassword = (password: string) =>
  slot(() => argon2.hash(password, OPTIONS));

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
    const dummy = await dummyHash;
    await slot(() => argon2.verify(dummy, password)).catch(() => false);
    return false;
  }
  return slot(() => argon2.verify(hash, password)).catch(() => false);
}
