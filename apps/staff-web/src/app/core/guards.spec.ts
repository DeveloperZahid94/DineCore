import type { AuthStore } from '@dinecore/web-core';
import { homeFor } from './guards';

const as = (...perms: string[]) => ({ can: (p: string) => perms.includes(p) }) as unknown as AuthStore;

describe('homeFor (where each role starts)', () => {
  it('sends managers to the dashboard', () => expect(homeFor(as('report.read', 'branch.manage'))).toBe('/dashboard'));
  it('sends chefs to the kitchen', () => expect(homeFor(as('kitchen.operate'))).toBe('/kitchen'));
  it('sends waiters to the floor', () => expect(homeFor(as('service.operate', 'order.manage'))).toBe('/waiter'));
  it('sends cashiers to the till', () => expect(homeFor(as('payment.record', 'bill.manage'))).toBe('/cashier'));
  it('sends auditors to reports', () => expect(homeFor(as('report.read'))).toBe('/reports'));
});
