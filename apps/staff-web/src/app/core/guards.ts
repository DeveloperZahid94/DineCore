import { inject } from '@angular/core';
import { Router, type CanActivateFn } from '@angular/router';
import { AuthStore } from '@dinecore/web-core';
import { NAV, pageForUrl } from './nav';

/** UX only — the API enforces every permission independently. */
export const authGuard: CanActivateFn = (_route, state) => {
  const auth = inject(AuthStore);
  if (!auth.isAuthenticated()) return inject(Router).createUrlTree(['/login'], { queryParams: { returnUrl: state.url } });
  // A temporary password must be replaced before anything else (the API enforces this too).
  return auth.mustChangePassword() ? inject(Router).createUrlTree(['/change-password']) : true;
};

/** The change-password page: any signed-in user, forced or voluntary. */
export const signedInGuard: CanActivateFn = () =>
  inject(AuthStore).isAuthenticated() ? true : inject(Router).createUrlTree(['/login']);

export const guestOnlyGuard: CanActivateFn = () =>
  inject(AuthStore).isAuthenticated() ? inject(Router).createUrlTree(['/']) : true;

export const permissionGuard: CanActivateFn = (route, state) => {
  const auth = inject(AuthStore);
  const perms = (route.data['perms'] as string[] | undefined) ?? [];
  // ...and the page must be one the manager gave this person (pages narrow the role).
  const allowed = (perms.length === 0 || auth.canAny(...perms)) && auth.canOpenPage(pageForUrl(state.url));
  return allowed ? true : inject(Router).createUrlTree(['/']);
};

/** Where each role starts its day: the usual page if they were given it, else their first page, else My dashboard. */
export function homeFor(auth: AuthStore): string {
  const usual =
    auth.can('report.read') && auth.can('branch.manage') ? '/dashboard'
    : auth.can('kitchen.operate') && !auth.can('service.operate') ? '/kitchen'
    : auth.can('service.operate') ? '/waiter'
    : auth.can('payment.record') ? '/cashier'
    : auth.can('report.read') ? '/reports'
    : '/orders';
  const opens = (path: string) => {
    const n = NAV.find((x) => x.path === path);
    return !!n && (!n.perms.length || auth.canAny(...n.perms)) && auth.canOpenPage(n.page);
  };
  if (opens(usual)) return usual;
  return NAV.find((n) => n.page && opens(n.path))?.path ?? '/me';
}

export const homeRedirectGuard: CanActivateFn = () => inject(Router).createUrlTree([homeFor(inject(AuthStore))]);
