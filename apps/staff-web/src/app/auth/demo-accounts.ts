/**
 * DEVELOPMENT ONLY. Demo sign-ins created by `npm run seed:demo`.
 * Guarded by `ngDevMode`, which production builds replace with `false`, so this
 * list (and the passwords) are removed from production bundles entirely.
 */
declare const ngDevMode: unknown;

import type { IconName } from '@dinecore/ui';

export interface DemoAccount {
  role: string;
  icon: IconName;
  email: string;
  password: string;
}

export const DEMO_ACCOUNTS: DemoAccount[] =
  typeof ngDevMode === 'undefined' || ngDevMode
    ? [
        { role: 'Owner', icon: 'star', email: 'owner@spiceroute.demo', password: 'demo-password-123' },
        { role: 'Chef', icon: 'chef', email: 'chef@spiceroute.demo', password: 'demo-password-123' },
        { role: 'Kitchen manager', icon: 'flame', email: 'kitchen@spiceroute.demo', password: 'demo-password-123' },
        { role: 'Waiter', icon: 'serve', email: 'waiter@spiceroute.demo', password: 'demo-password-123' },
        { role: 'Cashier', icon: 'wallet', email: 'cashier@spiceroute.demo', password: 'demo-password-123' },
      ]
    : [];
