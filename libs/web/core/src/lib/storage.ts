type Area = 'local' | 'session';

function area(which: Area): Storage {
  return which === 'local' ? globalThis.localStorage : globalThis.sessionStorage;
}

/**
 * Web storage that never throws. Merely touching localStorage / sessionStorage throws a
 * SecurityError in Safari with "block all cookies" and in some in-app QR webviews; a store
 * that reads it while being constructed would stop the whole app from starting.
 * Reads give null and writes do nothing when storage is unavailable or full.
 */
export const safeStorage = {
  get(key: string, which: Area = 'local'): string | null {
    try {
      return area(which).getItem(key);
    } catch {
      return null;
    }
  },
  set(key: string, value: string, which: Area = 'local'): void {
    try {
      area(which).setItem(key, value);
    } catch {
      /* private mode or full: in-memory only */
    }
  },
  remove(key: string, which: Area = 'local'): void {
    try {
      area(which).removeItem(key);
    } catch {
      /* unavailable */
    }
  },
};
