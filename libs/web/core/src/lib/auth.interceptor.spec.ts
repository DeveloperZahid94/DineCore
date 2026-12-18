import { isSignInUrl } from './auth.interceptor';

describe('isSignInUrl (never a page to return to after signing in)', () => {
  it('matches the sign-in pages, with or without a query', () => {
    for (const url of ['/login', '/login?returnUrl=%2Fdashboard', '/register', '/forgot-password', '/reset-password?token=x', '/invite?token=y', '/change-password']) {
      expect(isSignInUrl(url)).toBe(true);
    }
  });
  it('leaves pages inside the app alone', () => {
    for (const url of ['/', '/dashboard', '/orders?scope=all', '/loginx', '/me', '/settings/login-rules']) {
      expect(isSignInUrl(url)).toBe(false);
    }
  });
});
