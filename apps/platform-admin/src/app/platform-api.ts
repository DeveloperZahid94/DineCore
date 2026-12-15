import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { formatMoney, toMinor } from '@dinecore/domain';
import { API_URL } from '@dinecore/web-core';

// ---------------------------------------------------------------- types
export type TenantStatus = 'active' | 'suspended' | 'closed';
export type SubscriptionStatus = 'trialing' | 'active' | 'past_due' | 'cancelled';
export type BillingCycle = 'monthly' | 'yearly';
export type InvoiceStatus = 'open' | 'paid' | 'void';
export type InvoiceFilter = 'overdue' | 'due_soon' | 'open' | 'paid' | 'void' | '';
export type PaymentMethod = 'bank_transfer' | 'card' | 'cash' | 'cheque' | 'online' | 'other';
export type EmailProvider = 'brevo' | 'sendgrid' | 'smtp';

export interface MoneyLine { currency: string; amount: string }

export interface Overview {
  tenants: number; activeTenants: number; suspendedTenants: number; closedTenants: number;
  trialingTenants: number; pastDueTenants: number; branches: number; staff: number;
  ordersToday: number; orders30d: number; gmv30d: string; newTenants30d: number;
  billing: {
    outstanding: MoneyLine[]; overdue: MoneyLine[]; dueSoon: MoneyLine[]; collected30d: MoneyLine[]; mrr: MoneyLine[];
    openInvoices: number; overdueInvoices: number; dueSoonInvoices: number;
  };
  plans: { code: string; name: string; tenants: number }[];
}

export interface TenantRow {
  id: string; name: string; slug: string; status: TenantStatus; currency: string;
  planCode: string; planName: string; planExpiresAt: string | null; createdAt: string;
  subscriptionStatus: SubscriptionStatus; billingCycle: BillingCycle; cancelAtPeriodEnd: boolean;
  owner: { name: string; email: string } | null; branches: number; orders30d: number; lastOrderAt: string | null;
  openBalance: string; balanceCurrency: string; nextDueDate: string | null; overdue: boolean;
}

export interface Invoice {
  id: string; number: string; tenantId: string; tenantName: string; planCode: string; billingCycle: BillingCycle;
  description: string; periodStart: string; periodEnd: string; amount: string; currency: string;
  issuedAt: string; dueDate: string; status: InvoiceStatus; overdue: boolean; daysOverdue: number;
  paidAt: string | null; paymentMethod: PaymentMethod | null; paymentReference: string | null;
  voidReason: string | null; notes: string | null; reminderCount: number; lastReminderAt: string | null;
  billingEmail?: string | null; tenantStatus?: TenantStatus; subscriptionStatus?: SubscriptionStatus;
}

export interface TenantUser {
  id: string; fullName: string; email: string; role: string; status: 'invited' | 'active' | 'disabled';
  lastLoginAt: string | null; mustChangePassword: boolean; passwordExpiresAt: string | null; locked: boolean;
}

export interface EmailSettings {
  provider: EmailProvider; fromEmail: string; fromName: string; replyTo: string | null; secretHint: string;
  smtpHost: string | null; smtpPort: number | null; smtpSecure: boolean; smtpUser: string | null; isEnabled: boolean;
  lastTestAt: string | null; lastTestOk: boolean | null; lastError: string | null; updatedAt: string;
}

export interface TenantDetail extends TenantRow {
  limits: { branches: number; tables: number; staff: number };
  usage: { branches: number; tables: number; staff: number; menuItems: number; orders30d: number; gmv30d: string };
  subscription: {
    status: SubscriptionStatus; billingCycle: BillingCycle; billingEmail: string | null; price: string; priceCurrency: string;
    paidThrough: string | null; cancelAtPeriodEnd: boolean; cancelledAt: string | null; cancelReason: string | null;
  };
  invoices: Invoice[];
  users: TenantUser[];
  email: EmailSettings | null;
  branchesList: { id: string; name: string; city: string | null; timezone: string; isActive: boolean }[];
  history: { action: string; data: Record<string, unknown>; at: string }[];
  modules: TenantModule[];
}

export interface Plan {
  id: string; code: string; name: string; description: string; priceMonthly: string; priceYearly: string; currency: string;
  trialDays: number; maxBranches: number; maxTables: number; maxStaff: number; features: string[];
  sortOrder: number; isActive: boolean; tenants: number;
  /** Optional module codes the plan includes (core modules are always included). */
  modules: string[];
}

/** An optional or core part of DineCore, as the console shows it. */
export interface AppModule {
  code: string; name: string; description: string; icon: string; app: 'staff' | 'guest' | 'both';
  /** Where it shows: staff menu items, guest screens. */
  menu: string[]; core: boolean; sortOrder: number;
  /** modules_list: plans that include it. */
  plans?: number;
}
/** A restaurant's module: what its plan says, the admin's override and the result. */
export interface TenantModule extends AppModule { inPlan: boolean; override: boolean | null; on: boolean }

export interface Credentials { email: string; tempPassword: string; expiresAt: string; loginUrl: string }
export interface AuditRow { action: string; tenantName: string | null; data: Record<string, unknown>; ip: string | null; at: string; adminEmail: string }

// ---------------------------------------------------------------- formatting (never float maths)
export function money(amount: string | null | undefined, currency: string): string {
  try {
    return formatMoney(toMinor(amount || '0'), currency);
  } catch {
    return `${amount ?? '0'} ${currency}`;
  }
}

/** "$1,200 · Rs 5,000" (or "—" when empty). Amounts in different currencies are never added together. */
export function moneyLines(lines: MoneyLine[] | undefined): string {
  return lines?.length ? lines.map((l) => money(l.amount, l.currency)).join(' · ') : '—';
}

export const SUBSCRIPTION_LABEL: Record<SubscriptionStatus, string> = {
  trialing: 'Trial', active: 'Active', past_due: 'Past due', cancelled: 'Cancelled',
};
export const SUBSCRIPTION_BADGE: Record<SubscriptionStatus, string> = {
  trialing: 'dc-badge--info', active: 'dc-badge--success', past_due: 'dc-badge--warning', cancelled: 'dc-badge--danger',
};
export const METHOD_LABEL: Record<PaymentMethod, string> = {
  bank_transfer: 'Bank transfer', card: 'Card', cash: 'Cash', cheque: 'Cheque', online: 'Online', other: 'Other',
};

export function invoiceBadge(i: Invoice): { cls: string; text: string } {
  if (i.status === 'paid') return { cls: 'dc-badge--success', text: 'Paid' };
  if (i.status === 'void') return { cls: '', text: 'Void' };
  if (i.overdue) return { cls: 'dc-badge--danger', text: `Overdue ${i.daysOverdue}d` };
  return { cls: 'dc-badge--warning', text: 'Unpaid' };
}

/** Ready-to-paste message for the restaurant owner (WhatsApp / email). */
export function credentialsMessage(c: Credentials, restaurant: string): string {
  const until = new Date(c.expiresAt).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
  return [
    `Your DineCore login for ${restaurant}`,
    ``,
    `Sign in: ${c.loginUrl}`,
    `Email: ${c.email}`,
    `Temporary password: ${c.tempPassword}`,
    ``,
    `This password works until ${until}. You will be asked to choose your own password the first time you sign in.`,
  ].join('\n');
}

// ---------------------------------------------------------------- API client
/** Typed client for /api/v1/platform. The interceptor adds the platform token. */
@Injectable({ providedIn: 'root' })
export class PlatformApi {
  private readonly http = inject(HttpClient);
  private readonly base = `${inject(API_URL)}/api/v1/platform`;

  private get<T>(path: string, params?: Record<string, string>) {
    return firstValueFrom(this.http.get<T>(`${this.base}${path}`, params ? { params } : {}));
  }
  private post<T = void>(path: string, body: unknown = {}) {
    return firstValueFrom(this.http.post<T>(`${this.base}${path}`, body));
  }
  private put<T = void>(path: string, body: unknown) {
    return firstValueFrom(this.http.put<T>(`${this.base}${path}`, body));
  }

  overview = () => this.get<Overview>('/overview');
  audit = () => this.get<{ items: AuditRow[] }>('/audit').then((r) => r.items);
  plans = () => this.get<{ items: Plan[] }>('/plans').then((r) => r.items);
  savePlan = (code: string, body: unknown) => this.put<Plan>(`/plans/${encodeURIComponent(code)}`, body);
  modules = () => this.get<{ items: AppModule[] }>('/modules').then((r) => r.items);
  setPlanModules = (code: string, modules: string[]) => this.put<Plan>(`/plans/${encodeURIComponent(code)}/modules`, { modules });
  setTenantModules = (id: string, overrides: Record<string, boolean>) =>
    this.put<{ items: TenantModule[] }>(`/tenants/${id}/modules`, { overrides }).then((r) => r.items);

  tenants = (params: Record<string, string>) => this.get<{ total: number; items: TenantRow[] }>('/tenants', params);
  tenant = (id: string) => this.get<TenantDetail>(`/tenants/${id}`);
  createTenant = (body: unknown) =>
    this.post<{ tenantId: string; userId: string; branchId: string; credentials: Credentials; emailed: boolean }>('/tenants', body);
  setStatus = (id: string, status: TenantStatus, reason: string) => this.post(`/tenants/${id}/status`, { status, reason });
  updateSubscription = (id: string, body: unknown) => this.post(`/tenants/${id}/subscription`, body);
  cancel = (id: string, mode: 'period_end' | 'immediate', reason: string) =>
    this.post<{ mode: 'period_end' | 'immediate'; effectiveAt: string | null }>(`/tenants/${id}/cancel`, { mode, reason });
  resume = (id: string, reason: string) => this.post(`/tenants/${id}/resume`, { reason });
  resetPassword = (userId: string, sendEmail: boolean) =>
    this.post<{ credentials: Credentials; emailed: boolean }>(`/users/${userId}/reset-password`, { sendEmail });

  invoices = (params: Record<string, string>) => this.get<{ total: number; items: Invoice[] }>('/invoices', params);
  generateInvoice = (tenantId: string, body: unknown) => this.post<{ invoice: Invoice; emailed: boolean }>(`/tenants/${tenantId}/invoices`, body);
  generateDue = (body: unknown) => this.post<{ created: number; emailed: number }>('/invoices/generate-due', body);
  remindOverdue = () => this.post<{ sent: number; failed: number }>('/invoices/remind-overdue');
  remind = (id: string) => this.post<{ sent: number; failed: number }>(`/invoices/${id}/remind`);
  recordPayment = (id: string, body: unknown) => this.post<Invoice>(`/invoices/${id}/payment`, body);
  voidInvoice = (id: string, reason: string) => this.post<Invoice>(`/invoices/${id}/void`, { reason });

  saveEmail = (tenantId: string, body: unknown) => this.put(`/tenants/${tenantId}/email`, body);
  removeEmail = (tenantId: string) => firstValueFrom(this.http.delete<void>(`${this.base}/tenants/${tenantId}/email`));
  testEmail = (tenantId: string, to: string) => this.post<{ ok: boolean; error: string | null }>(`/tenants/${tenantId}/email/test`, { to });
}
