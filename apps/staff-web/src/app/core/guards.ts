import { inject } from '@angular/core';
import { Router, type CanActivateFn } from '@angular/router';
import { AuthStore } from '@dinecore/web-core';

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

export const permissionGuard: CanActivateFn = (route) => {
  const auth = inject(AuthStore);
  const perms = (route.data['perms'] as string[] | undefined) ?? [];
  return perms.length === 0 || auth.canAny(...perms) ? true : inject(Router).createUrlTree(['/']);
};

/** Where each role starts its day. */
export function homeFor(auth: AuthStore): string {
  if (auth.can('report.read') && auth.can('branch.manage')) return '/dashboard';
  if (auth.can('kitchen.operate') && !auth.can('service.operate')) return '/kitchen';
  if (auth.can('service.operate')) return '/waiter';
  if (auth.can('payment.record')) return '/cashier';
  if (auth.can('report.read')) return '/reports';
  return '/orders';
}

export const homeRedirectGuard: CanActivateFn = () => inject(Router).createUrlTree([homeFor(inject(AuthStore))]);
