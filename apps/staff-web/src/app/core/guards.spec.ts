import type { AuthStore } from '@dinecore/web-core';
import { homeFor } from './guards';

const store = (perms: string[], pages: string[] | null) => ({
  can: (p: string) => perms.includes(p),
  canAny: (...ps: string[]) => ps.some((p) => perms.includes(p)),
  canOpenPage: (page?: string) => !page || pages === null || pages.includes(page),
}) as unknown as AuthStore;
const as = (...perms: string[]) => store(perms, null);

describe('homeFor (where each role starts)', () => {
  it('sends managers to the dashboard', () => expect(homeFor(as('report.read', 'branch.manage'))).toBe('/dashboard'));
  it('sends chefs to the kitchen', () => expect(homeFor(as('kitchen.operate'))).toBe('/kitchen'));
  it('sends waiters to the floor', () => expect(homeFor(as('service.operate', 'order.manage'))).toBe('/waiter'));
  it('sends cashiers to the till', () => expect(homeFor(as('payment.record', 'bill.manage'))).toBe('/cashier'));
  it('sends auditors to reports', () => expect(homeFor(as('report.read'))).toBe('/reports'));
});

describe('homeFor with pages chosen by a manager', () => {
  it('keeps the usual start page when it was given', () => expect(homeFor(store(['kitchen.operate'], ['kitchen']))).toBe('/kitchen'));
  it('goes to their first page when the usual one was not given', () =>
    expect(homeFor(store(['report.read', 'branch.manage', 'order.read', 'kitchen.operate'], ['kitchen']))).toBe('/kitchen'));
  it('goes to My dashboard when no page was given', () => expect(homeFor(store(['service.operate', 'order.read'], []))).toBe('/me'));
});
