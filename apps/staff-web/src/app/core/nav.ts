import type { IconName } from '@dinecore/ui';
import { STAFF_PAGES, type StaffPage } from '@dinecore/contracts';
import type { ModuleCode } from './modules.store';

export interface NavItem {
  path: string;
  label: string;
  icon: IconName;
  perms: string[];
  group: 'Operations' | 'Setup' | 'Insights';
  hint: string;
  /** Optional module (plan) the page belongs to; hidden when the plan leaves it out. */
  module?: ModuleCode;
  /** The page a manager gives or withholds (STAFF_PAGES); none = always there. */
  page?: StaffPage;
}

const ITEMS: NavItem[] = [
  { path: '/dashboard', label: 'Dashboard', icon: 'dashboard', perms: ['report.read'], group: 'Operations', hint: 'Today at a glance', module: 'reports' },
  { path: '/orders', label: 'Orders', icon: 'orders', perms: ['order.read'], group: 'Operations', hint: 'Every order, live' },
  { path: '/kitchen', label: 'Kitchen', icon: 'chef', perms: ['kitchen.operate'], group: 'Operations', hint: 'Kitchen display' },
  { path: '/waiter', label: 'Floor', icon: 'serve', perms: ['service.operate'], group: 'Operations', hint: 'Tables, serving & requests' },
  { path: '/cashier', label: 'Cashier', icon: 'wallet', perms: ['payment.record', 'bill.manage'], group: 'Operations', hint: 'Bills & cash' },
  { path: '/bills', label: 'Bills', icon: 'receipt', perms: ['payment.record', 'bill.manage', 'report.read'], group: 'Operations', hint: 'Bill history & search' },
  { path: '/expenses', label: 'Expenses', icon: 'coins', perms: ['expense.read'], group: 'Operations', hint: 'Spending, suppliers & credit', module: 'expenses' },
  { path: '/menu', label: 'Menu', icon: 'soup', perms: ['menu.read'], group: 'Setup', hint: 'Dishes, prices, photos & 3D' },
  { path: '/tables', label: 'Tables & QR', icon: 'qr', perms: ['table.manage'], group: 'Setup', hint: 'Floor plan & QR cards' },
  { path: '/staff', label: 'Staff', icon: 'users', perms: ['staff.read'], group: 'Setup', hint: 'Team, shifts & performance' },
  { path: '/payroll', label: 'Payroll', icon: 'cash', perms: ['payroll.manage'], group: 'Setup', hint: 'Pay runs, leave, bonuses, advances & payslips', module: 'payroll' },
  { path: '/settings', label: 'Settings', icon: 'settings', perms: ['tenant.manage', 'branch.manage'], group: 'Setup', hint: 'Brand, branches, tax' },
  { path: '/reports', label: 'Reports', icon: 'chart', perms: ['report.read'], group: 'Insights', hint: 'Profit & loss, sales, tax, expenses, payroll', module: 'reports' },
  { path: '/audit', label: 'Audit log', icon: 'audit', perms: ['audit.read'], group: 'Insights', hint: 'Who did what', module: 'audit' },
  // Everyone (no permission needed).
  { path: '/me', label: 'My dashboard', icon: 'gauge', perms: [], group: 'Insights', hint: 'Your day, rewards, leave, payslips & messages' },
];

/** Every menu entry, with the page code that gives or withholds it. */
export const NAV: NavItem[] = ITEMS.map((n) => ({ ...n, page: STAFF_PAGES.find((p) => p.path === n.path)?.code }));

/** The page code for a URL ("/reports/sales" → reports), if it is one a manager controls. */
export const pageForUrl = (url: string): StaffPage | undefined =>
  STAFF_PAGES.find((p) => url === p.path || url.startsWith(p.path + '/') || url.startsWith(p.path + '?'))?.code;

