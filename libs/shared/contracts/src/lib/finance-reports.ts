import { z } from 'zod';

/**
 * Finance reports (db/functions/R__61): plain books for the accountant and tax returns.
 * Money is a decimal string; every total is summed exactly by the database.
 */

const range = {
  branchId: z.uuid().optional(),
  from: z.iso.date(),
  to: z.iso.date(),
};
/** A screen asks for one page; an export asks for everything (at most 50 000 rows). */
const paging = {
  limit: z.coerce.number().int().min(1).max(50_000).default(15),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
};

export const billRegisterQuery = z.object({ ...range, ...paging, status: z.enum(['all', 'paid', 'void']).default('all') });
export const expenseBookQuery = z.object({
  ...range,
  ...paging,
  categoryId: z.uuid().optional(),
  supplierId: z.uuid().optional(),
  salaries: z.enum(['all', 'exclude', 'only']).default('all'),
});
/** Payroll is per branch, whole months, at most 12. */
export const payrollBookQuery = z.object({ branchId: z.uuid(), from: z.iso.date(), to: z.iso.date() });

export type SalariesFilter = z.infer<typeof expenseBookQuery>['salaries'];
export type BillStatusFilter = z.infer<typeof billRegisterQuery>['status'];

/** Who and what a printed report is about. */
export interface ReportHead {
  restaurant: string;
  currency: string;
  locale: string;
  taxLabel: string | null;
  taxNumber: string | null;
  branches: string[];
  allBranches: boolean;
  from: string;
  to: string;
  generatedAt: string;
}

export interface PnlReport {
  head: ReportHead;
  expensesIncluded: boolean;
  income: { bills: number; netSales: string; serviceCharges: string; total: string; taxCollected: string; grossReceipts: string };
  expenses: { total: string; byCategory: { name: string; count: number; amount: string }[] } | null;
  netProfit: string | null;
  months: { month: string; income: string; expenses: string | null; profit: string | null }[];
  salariesNotPaid: string | null;
}

export interface SalesBookRow { netSales: string; serviceCharges: string; tax: string; total: string; bills: number }
export interface SalesBook {
  head: ReportHead;
  days: (SalesBookRow & { day: string })[];
  totals: SalesBookRow & { averageBill: string | null; days: number };
  byBranch: (SalesBookRow & { branch: string })[];
  months: (SalesBookRow & { month: string })[];
  payments: { method: string; count: number; amount: string; reversedCount: number; reversedAmount: string }[];
  byAccount: { account: string; kind: string; count: number; amount: string; reversedCount: number; reversedAmount: string }[];
  voided: { count: number; amount: string };
}

export interface ItemSales {
  head: ReportHead;
  items: { category: string; name: string; quantity: number; amount: string; bills: number; share: number | null }[];
  categories: { category: string; dishes: number; quantity: number; amount: string; share: number | null }[];
  totals: { dishes: number; quantity: number; amount: string };
}

export interface TaxReport {
  head: ReportHead;
  lines: { kind: 'tax' | 'charge'; name: string; label: string; rate: string; included: boolean; bills: number; amount: string }[];
  months: (SalesBookRow & { month: string; byTax: Record<string, string> })[];
  totals: SalesBookRow;
}

export interface BillRegister {
  head: ReportHead;
  total: number;
  totals: { paid: number; voided: number; netSales: string; serviceCharges: string; tax: string; total: string; voidedAmount: string };
  items: {
    number: string; status: 'paid' | 'void'; at: string; day: string; time: string; branch: string; table: string;
    netSales: string; serviceCharges: string; tax: string; total: string; voidReason: string | null;
  }[];
}

export interface ExpenseBookGroup { name: string | null; count: number; amount: string; paid: string; due: string }
export interface ExpenseBook {
  head: ReportHead;
  total: number;
  totals: { count: number; amount: string; paid: string; due: string };
  byCategory: ExpenseBookGroup[];
  bySupplier: ExpenseBookGroup[];
  byMonth: { month: string; count: number; amount: string }[];
  items: {
    date: string; branch: string; category: string; supplier: string | null; description: string | null; reference: string | null;
    amount: string; paid: string; due: string;
  }[];
}

export interface PayrollBookTotals {
  days: number; hours: number; overtimeHours: number; basic: string; overtime: string; commission: string; ratingBonus: string;
  bonuses: string; leavePay: string; deductions: string; advances: string; gross: string; net: string; paid: string;
}
export interface PayrollBook {
  head: ReportHead;
  months: { month: string; label: string; status: 'estimate' | 'approved' | 'paid'; people: number; gross: string; deductions: string;
            advances: string; net: string; paid: string }[];
  people: (PayrollBookTotals & { userId: string; name: string; roleName: string; months: number; estimated: boolean })[];
  totals: PayrollBookTotals & { people: number };
}

export const accountsReportQuery = z.object({ ...range, ...paging, accountId: z.uuid().optional() });

/** Money accounts over a period (R__65): per account, day by day, and every entry. */
export interface AccountsReport {
  head: ReportHead;
  accounts: { id: string; name: string; kind: string; branch: string | null; closed: boolean; opening: string; in: string; out: string; closing: string }[];
  totals: { opening: string; in: string; out: string; closing: string };
  days: { day: string; in: string; out: string; net: string }[];
  total: number;
  entries: {
    day: string; time: string; account: string;
    kind: 'guest_payment' | 'expense' | 'salary' | 'supplier_advance' | 'transfer_in' | 'transfer_out';
    ref: string; description: string; in: string; out: string; balance: string;
  }[];
}
