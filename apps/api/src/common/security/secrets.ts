import { hkdfSync, randomInt } from 'node:crypto';

/**
 * Derives a purpose-specific 32-byte key (base64) from the platform master key
 * with HKDF-SHA256. Each purpose gets an independent key, so a key used for
 * email-provider secrets can never decrypt WhatsApp secrets, and vice versa.
 */
export function deriveKey(masterKeyB64: string, purpose: string): string {
  const master = Buffer.from(masterKeyB64, 'base64');
  return Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), `dinecore:${purpose}:v1`, 32)).toString('base64');
}

/** No 0/O, 1/l/I: easy to read out over the phone or copy by hand. */
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';

/**
 * Temporary password like "Kp7m-Xq3r-Tz9w-Hn4c": 16 random characters
 * (~92 bits) from a CSPRNG. Only ever shown once and must be changed at the
 * first sign-in.
 */
export function generateTempPassword(): string {
  const groups: string[] = [];
  for (let g = 0; g < 4; g++) {
    let s = '';
    for (let i = 0; i < 4; i++) s += ALPHABET[randomInt(ALPHABET.length)];
    groups.push(s);
  }
  return groups.join('-');
}

/** Last 4 characters, for "key ending in …abcd" in the UI. */
export const secretHint = (secret: string): string => secret.slice(-4);

/** Temporary passwords stop working after this long if unused. */
export const TEMP_PASSWORD_TTL_MS = 72 * 60 * 60 * 1000;
