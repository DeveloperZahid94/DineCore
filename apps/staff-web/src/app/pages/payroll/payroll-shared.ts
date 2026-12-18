export type PayType = 'monthly' | 'hourly' | 'daily';
export type PayStatus = 'draft' | 'approved' | 'paid';
export type LeaveKind = 'paid' | 'unpaid' | 'sick';
export type LeaveStatus = 'pending' | 'approved' | 'rejected' | 'cancelled';
export interface Leave {
  id: string; userId: string; name: string; kind: LeaveKind; from: string; to: string; days: number; note: string | null;
  status: LeaveStatus; createdAt: string; version: number; decidedBy: string | null; decidedAt: string | null; decisionNote: string | null; mine: boolean;
}
export const LEAVE_KIND: Record<LeaveKind, { label: string; icon: string }> = {
  paid: { label: 'Paid leave', icon: '🏖️' },
  sick: { label: 'Sick leave', icon: '🤒' },
  unpaid: { label: 'Unpaid leave', icon: '📅' },
};
export const LEAVE_STATUS: Record<LeaveStatus, { label: string; badge: string }> = {
  pending: { label: 'Waiting', badge: 'dc-badge--warning' },
  approved: { label: 'Approved', badge: 'dc-badge--success' },
  rejected: { label: 'Not approved', badge: 'dc-badge--danger' },
  cancelled: { label: 'Cancelled', badge: '' },
};

export interface PaySettings {
  branchId: string; payType: PayType; rate: string; overtimeAfter: number | null; overtimeRate: string | null;
  commissionPct: string; fiveStarBonus: string; paidLeavePerYear: number; version: number;
}
export interface PayPerson { userId: string; name: string; role: string; roleName: string; status: string; pay: PaySettings | null }

export interface Adjustment { id: string; kind: 'bonus' | 'deduction' | 'advance'; amount: string; note: string | null; at: string }
export interface PayRow {
  slipId?: string; userId: string; name: string; roleName: string; payType: PayType; rate: string;
  days: number; hours: number; overtimeHours: number;
  basePay: string; overtimePay: string; commission: string; ratingBonus: string; bonuses: string; deductions: string; advances: string;
  gross: string; net: string; carried: string; expenseId?: string | null;
  paidLeaveDays: number; unpaidLeaveDays: number; leavePay: string; leaveDeduction: string;
  detail: { sales: string; commissionPct: string; fiveStar: number; fiveStarBonus: string; overtimeAfter: number | null;
            overtimeRate: string | null; adjustments: Adjustment[]; leave?: { kind: LeaveKind; from: string; to: string; note: string | null }[] };
}
export interface Payroll {
  period: string; label: string; status: PayStatus; monthEnded: boolean;
  run: { id: string; version: number; approvedAt: string; paidAt: string | null; paidOn: string | null; method: string | null; account?: string | null;
         approvedBy: string | null; paidBy: string | null } | null;
  people: PayRow[];
  totals: { people: number; gross: string; deductions: string; advances: string; net: string; hours: number };
  withoutPay: number;
}
export interface Payslip extends Omit<PayRow, 'slipId' | 'userId' | 'expenseId'> {
  restaurant: string; currency: string; locale: string; branch: string; period: string; label: string; status: PayStatus;
  paidOn: string | null; method: string | null;
}

export const PAY_TYPE: Record<PayType, { label: string; unit: string }> = {
  monthly: { label: 'Monthly salary', unit: 'a month' },
  hourly: { label: 'Hourly', unit: 'an hour' },
  daily: { label: 'Daily wage', unit: 'a day' },
};

export const ADJUST_KIND: Record<Adjustment['kind'], { label: string; sign: '+' | '−'; badge: string }> = {
  bonus: { label: 'Bonus', sign: '+', badge: 'dc-badge--success' },
  deduction: { label: 'Deduction', sign: '−', badge: 'dc-badge--danger' },
  advance: { label: 'Advance', sign: '−', badge: 'dc-badge--warning' },
};

/** "2026-12" one month earlier / later. */
export function shiftMonth(period: string, by: number): string {
  const [y, m] = period.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + by, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function hoursLabel(h: number): string {
  const mins = Math.round(h * 60);
  return mins < 60 ? `${mins}m` : `${Math.floor(mins / 60)}h${mins % 60 ? ` ${String(mins % 60).padStart(2, '0')}m` : ''}`;
}
