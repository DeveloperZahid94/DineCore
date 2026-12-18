import type { IconName } from '@dinecore/ui';

export type ExpenseStatus = 'unpaid' | 'partial' | 'paid' | 'void';
export type PayMethod = 'cash' | 'bank' | 'card' | 'wallet';

export interface ExpenseRow {
  id: string; date: string; category: string; supplierId: string | null; supplier: string | null;
  description: string | null; reference: string | null; branch: string;
  amount: string; paid: string; due: string; status: ExpenseStatus; dueDate: string | null; overdue: boolean; createdAt: string;
}
export interface ExpensePayment {
  id: string; amount: string; method: PayMethod | 'advance'; paidOn: string; note: string | null;
  /** The money account it was paid from (none when paid from a supplier's advance). */
  account?: string | null;
  by: string | null; at: string; voidedAt: string | null; voidReason: string | null;
}
export interface ExpenseDoc extends Omit<ExpenseRow, 'branch'> {
  version: number; branchId: string; branch: string; advanceAvailable: string;
  createdBy: string | null; voidedAt: string | null; voidReason: string | null; voidedBy: string | null;
  payments: ExpensePayment[]; duplicate?: boolean;
}
export interface ExpenseSummary {
  count: number; spent: string; paid: string; owed: string; unpaid: number; partial: number; paidCount: number; void: number; overdue: number;
}
export interface ExpensePage { summary: ExpenseSummary; items: ExpenseRow[]; total: number; hasMore: boolean }

export interface Supplier {
  id: string; name: string; phone: string | null; note: string | null; version: number; archived: boolean;
  owed: string; advance: string; openBills: number; lastActivity: string | null;
}
export interface LedgerEntry {
  type: 'bill' | 'payment' | 'advance' | 'from_advance'; id: string; expenseId?: string | null; date: string;
  amount: string; method?: string; account?: string | null; text: string | null; reference?: string | null; voided: boolean; voidReason?: string | null;
}
export interface SupplierLedger extends Omit<Supplier, 'openBills' | 'lastActivity'> {
  open: { id: string; date: string; description: string | null; reference: string | null; amount: string; due: string; dueDate: string | null }[];
  entries: LedgerEntry[];
}
export interface Category { id: string; name: string; uses: number }

export const EXPENSE_STATUS: Record<ExpenseStatus, { label: string; badge: string }> = {
  unpaid: { label: 'On credit', badge: 'dc-badge--warning' },
  partial: { label: 'Part paid', badge: 'dc-badge--info' },
  paid: { label: 'Paid', badge: 'dc-badge--success' },
  void: { label: 'Void', badge: 'dc-badge--danger' },
};

export const METHODS: { code: PayMethod; label: string; icon: IconName }[] = [
  { code: 'cash', label: 'Cash', icon: 'cash' },
  { code: 'bank', label: 'Bank', icon: 'building' },
  { code: 'card', label: 'Card', icon: 'card' },
  { code: 'wallet', label: 'Wallet', icon: 'wallet' },
];
export const methodLabel = (m: string) => (m === 'advance' ? 'From advance' : METHODS.find((x) => x.code === m)?.label ?? m);

/** Offered when a restaurant has few categories of its own yet. */
export const SUGGESTED_CATEGORIES = [
  'Groceries', 'Meat & poultry', 'Vegetables', 'Dairy', 'Beverages', 'Gas', 'Electricity', 'Water', 'Rent', 'Salaries',
  'Maintenance', 'Cleaning', 'Packaging', 'Transport', 'Marketing', 'Other',
];

/** Categories for the picker: the restaurant's own (most used first), then suggestions not yet used. */
export function categoryChoices(own: Category[]): string[] {
  const names = own.map((c) => c.name);
  const lower = new Set(names.map((n) => n.toLowerCase()));
  return [...names, ...SUGGESTED_CATEGORIES.filter((s) => !lower.has(s.toLowerCase()))];
}

/** "1250" / "1250.5" / "1,250" -> a valid decimal string, or null. */
export function cleanAmount(v: string | null | undefined): string | null {
  const s = (v ?? '').replace(/[,\s]/g, '');
  return /^\d{1,10}(\.\d{1,2})?$/.test(s) ? s : null;
}
