import type { GuestPosition } from '@dinecore/contracts';

export type LocateFailure = 'denied' | 'unavailable' | 'timeout' | 'unsupported';
export type LocateResult = { ok: true; position: GuestPosition } | { ok: false; reason: LocateFailure };

/**
 * The phone's position, once, for the restaurant's "only at the restaurant" check.
 * Needs a secure page (https or localhost). Never throws.
 */
export function locate(timeoutMs = 12_000): Promise<LocateResult> {
  if (typeof navigator === 'undefined' || !navigator.geolocation || !globalThis.isSecureContext) {
    return Promise.resolve({ ok: false, reason: 'unsupported' });
  }
  return new Promise((resolve) => {
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ ok: true, position: { lat: p.coords.latitude, lng: p.coords.longitude, accuracy: Math.round(p.coords.accuracy) } }),
      (e) => resolve({ ok: false, reason: e.code === e.PERMISSION_DENIED ? 'denied' : e.code === e.TIMEOUT ? 'timeout' : 'unavailable' }),
      { enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 30_000 },
    );
  });
}

/** What to tell the guest when the phone could not give a position. */
export function locateFailureText(reason: LocateFailure): string {
  switch (reason) {
    case 'denied':
      return 'Location is blocked for this page. Allow it in your browser’s site settings, then try again.';
    case 'timeout':
      return 'Your phone took too long to find its location. Try again, near a window if you can.';
    case 'unsupported':
      return 'This browser cannot share a location here.';
    default:
      return 'Your phone could not find its location. Check that location is switched on, then try again.';
  }
}
