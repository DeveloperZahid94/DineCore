import { InjectionToken, inject } from '@angular/core';

const meta = (name: string) =>
  typeof document !== 'undefined' ? document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`)?.content : undefined;

/**
 * API origin, e.g. https://api.dinecore.app. Read from
 * <meta name="dc-api" content="..."> so one build can be deployed anywhere.
 * "same-origin" means the host passes /api and /media on to the API.
 */
export const API_URL = new InjectionToken<string>('API_URL', {
  providedIn: 'root',
  factory: () => {
    const configured = meta('dc-api') || 'http://localhost:3000';
    if (configured === 'same-origin') return location.origin;
    return resolveApiUrl(configured, typeof location !== 'undefined' ? location.hostname : 'localhost');
  },
});

/** Websocket origin. Only differs from API_URL when the host cannot pass websockets on. */
export const REALTIME_URL = new InjectionToken<string>('REALTIME_URL', {
  providedIn: 'root',
  factory: () => meta('dc-realtime') || inject(API_URL),
});

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/**
 * Local testing on a phone: the page is opened as http://192.168.x.x:4200, where
 * "localhost" would mean the phone itself. If the configured API is on localhost
 * but the page is not, use the same machine the page came from. Real deployments
 * configure a real API host, so this never changes anything there.
 */
export function resolveApiUrl(configured: string, pageHost: string): string {
  try {
    const api = new URL(configured);
    if (!LOOPBACK.has(api.hostname) || LOOPBACK.has(pageHost) || !pageHost) return configured;
    api.hostname = pageHost;
    return api.origin;
  } catch {
    return configured;
  }
}

/** Turns API-relative media paths (/media/...) into absolute URLs. */
export function mediaUrl(api: string, url: string | null | undefined): string | null {
  if (!url) return null;
  return url.startsWith('/media/') ? `${api}${url}` : url;
}
