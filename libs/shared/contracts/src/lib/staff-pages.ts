// Plain constants, no zod: the staff app's guards need them at start-up, and a module
// that builds schemas at load time cannot be tree-shaken out of the first bundle.

/**
 * Menu pages a manager can give someone (V038). "My dashboard" is always there.
 * Pages only narrow the role: the database (core.page_allows) refuses anything the
 * role lacks, and anything a page not chosen would need. Keep in step with it.
 */
export const STAFF_PAGES = [
  { code: 'dashboard', label: 'Dashboard', path: '/dashboard' },
  { code: 'orders', label: 'Orders', path: '/orders' },
  { code: 'kitchen', label: 'Kitchen', path: '/kitchen' },
  { code: 'floor', label: 'Floor', path: '/waiter' },
  { code: 'cashier', label: 'Cashier', path: '/cashier' },
  { code: 'bills', label: 'Bills', path: '/bills' },
  { code: 'expenses', label: 'Expenses', path: '/expenses' },
  { code: 'menu', label: 'Menu', path: '/menu' },
  { code: 'tables', label: 'Tables & QR', path: '/tables' },
  { code: 'staff', label: 'Staff', path: '/staff' },
  { code: 'payroll', label: 'Payroll', path: '/payroll' },
  { code: 'settings', label: 'Settings', path: '/settings' },
  { code: 'reports', label: 'Reports', path: '/reports' },
  { code: 'audit', label: 'Audit log', path: '/audit' },
] as const;
export type StaffPage = (typeof STAFF_PAGES)[number]['code'];
