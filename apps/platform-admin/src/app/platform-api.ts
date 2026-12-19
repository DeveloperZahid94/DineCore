import { HttpClient, HttpErrorResponse } from '@angular/common/http';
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
  limits: { branches: number; tables: number; staff: number; mediaMb: number };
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
  /** Its look (only the platform sets it): theme id (null = default) and its own accent colour. */
  theme: string | null;
  brandColor: string | null;
  /** A delete that was started but not finished: the restaurant is closed meanwhile. */
  deletion: { at: string; statusBefore: TenantStatus } | null;
}

export interface Plan {
  id: string; code: string; name: string; description: string; priceMonthly: string; priceYearly: string; currency: string;
  trialDays: number; maxBranches: number; maxTables: number; maxStaff: number; features: string[];
  sortOrder: number; isActive: boolean; tenants: number;
  /** Storage for photos and 3D models, in MB. */
  maxMediaMb: number;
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

// ---- migrations
export interface MigrationItem {
  path: string; kind: 'migration' | 'repeatable'; name: string; version: string | null;
  state: 'applied' | 'pending' | 'edited' | 'older'; isNew: boolean; appliedAt: string | null; destructive: boolean;
}
export interface MigrationRun {
  id: string; source: 'console' | 'command'; actor: string; startedAt: string; durationMs: number;
  applied: string[]; failedFile: string | null; error: string | null;
}
export interface MigrationsOverview {
  canApply: boolean; problem: string | null; hash: string; items: MigrationItem[];
  unknown: { version: string; name: string; appliedAt: string }[];
  runs: MigrationRun[];
  checks: { name: string; ok: boolean; found: string[] }[];
  running: { current: string; done: number; total: number } | null;
  last: { at: string; ok: boolean; message: string } | null;
}

// ---- messages, pauses, maintenance
export interface Notice {
  id: string; tenantId: string | null; tenantName: string | null; tone: 'info' | 'warning' | 'danger'; message: string; guestMessage: string | null;
  startsAt: string; stopsAt: string | null; endsAt: string | null; untilPaid: boolean; cancelledAt: string | null; createdAt: string; createdBy: string;
  state: 'planned' | 'showing' | 'stopped' | 'over';
}
export interface NoticesOverview { total: number; items: Notice[]; restaurants: { id: string; name: string }[] }

// ---- SQL editor and backups
export interface SqlTable { name: string; update: boolean; delete: boolean; columns: { name: string; type: string }[] }
export interface SqlResult { columns: string[]; rows: (string | null)[][]; more: boolean }
export interface SqlPreview { rows: number; sample: Record<string, unknown>[] }
export interface BackupSettings { enabled: boolean; everyHours: number; keep: number }

// ---- photos and 3D models (db/functions/R__85)
/** The daily clean-up of files nothing uses: off, report (log only) or on. */
export type MediaAutoMode = 'off' | 'report' | 'on';
export interface MediaSettings { autoMode: MediaAutoMode; lastRunAt: string | null }
export interface MediaUsage { files: number; bytes: number }
export interface TenantMedia {
  limitMb: number;
  usage: MediaUsage;
  settings: MediaSettings;
  lastCleanup: { at: string; files: number; bytes: number; trigger: 'manual' | 'automatic'; by: string | null } | null;
}
/** What a clean-up would delete now (nothing deleted yet). */
export interface MediaCheck {
  total: MediaUsage;
  unusedFiles: number;
  unusedBytes: number;
  /** Unused but under a day old: kept until tomorrow. */
  recent: number;
  sample: { name: string; url: string; bytes: number; modifiedAt: string }[];
}
export interface RestoreResult { tenantId: string; name: string; slug: string; status: TenantStatus; rows: number; files: number; takenAt: string }

/** Hands a file to the browser's downloads (this computer). */
export function saveToComputer(blob: Blob, fileName: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
}

/** SHA-256 of a file, as hex. */
export async function sha256Hex(blob: Blob) {
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
export interface StoredBackup { id: string; at: string; automatic: boolean; rows: number; bytes: number }
export interface BackupsOverview {
  settings: BackupSettings;
  databaseBytes: number;
  backupBytes: number;
  restaurants: { id: string; name: string; status: TenantStatus; backups: StoredBackup[] }[];
}

export interface Credentials { email: string; tempPassword: string; expiresAt: string; loginUrl: string }
export interface AuditRow { action: string; tenantName: string | null; data: Record<string, unknown>; ip: string | null; at: string; adminEmail: string }

// ---------------------------------------------------------------- formatting (never float maths)
/** Currencies offered in the console's forms (any 3-letter code can still be typed). INR is the default. */
export const CURRENCIES = ['INR', 'USD', 'AED', 'SAR', 'GBP', 'EUR', 'PKR'];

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
  audit = (limit: number, offset: number) => this.get<{ items: AuditRow[]; total: number }>('/audit', { limit: String(limit), offset: String(offset) });
  plans = () => this.get<{ items: Plan[] }>('/plans').then((r) => r.items);
  savePlan = (code: string, body: unknown) => this.put<Plan>(`/plans/${encodeURIComponent(code)}`, body);
  modules = () => this.get<{ items: AppModule[] }>('/modules').then((r) => r.items);
  setPlanModules = (code: string, modules: string[]) => this.put<Plan>(`/plans/${encodeURIComponent(code)}/modules`, { modules });
  setTenantModules = (id: string, overrides: Record<string, boolean>) =>
    this.put<{ items: TenantModule[] }>(`/tenants/${id}/modules`, { overrides }).then((r) => r.items);

  tenants = (params: Record<string, string>) => this.get<{ total: number; items: TenantRow[] }>('/tenants', params);
  tenant = (id: string) => this.get<TenantDetail>(`/tenants/${id}`);
  tenantMedia = (id: string) => this.get<TenantMedia>(`/tenants/${id}/media`);
  checkMedia = (id: string) => this.post<MediaCheck>(`/tenants/${id}/media/check`);
  cleanMedia = (id: string, expectedFiles: number, password: string) =>
    this.post<{ deleted: MediaUsage; usage: MediaUsage }>(`/tenants/${id}/media/clean`, { expectedFiles, password });
  mediaSettings = () => this.get<MediaSettings>('/media/settings');
  saveMediaSettings = (autoMode: MediaAutoMode) => this.put<MediaSettings>('/media/settings', { autoMode });
  setTenantTheme = (id: string, theme: string, brandColor: string | null) => this.put(`/tenants/${id}/theme`, { theme, brandColor });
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

  sqlTables = () => this.get<{ tables: SqlTable[]; restaurants: { id: string; name: string }[] }>('/sql/tables');
  sqlRead = (sql: string, tenantId: string | null) => this.post<SqlResult>('/sql/read', { sql, tenantId });
  sqlPreview = (sql: string, tenantId: string | null) => this.post<SqlPreview>('/sql/preview', { sql, tenantId });
  sqlExecute = (sql: string, tenantId: string | null, expectedRows: number, password: string) =>
    this.post<SqlPreview>('/sql/execute', { sql, tenantId, expectedRows, password });

  notices = (limit: number, offset: number) => this.get<NoticesOverview>('/notices', { limit: String(limit), offset: String(offset) });
  createNotice = (body: unknown) => this.post<Notice>('/notices', body);
  endNotice = (id: string) => this.post(`/notices/${id}/end`);

  migrations = () => this.get<MigrationsOverview>('/migrations');
  migrationFile = (path: string) => this.get<{ path: string; sql: string }>('/migrations/file', { path });
  applyMigrations = (hash: string, backup: boolean, password: string) => this.post<{ started: true }>('/migrations/apply', { hash, backup, password });

  backups = () => this.get<BackupsOverview>('/backups');
  saveBackupSettings = (s: BackupSettings) => this.put('/backups/settings', s);
  createBackup = (tenantId: string) => this.post<{ id: string }>(`/tenants/${tenantId}/backups`);
  /** Saves a backup file to this computer: a fresh one (tenants/<id>/backup-file) or a stored one (backups/<id>/file). */
  async downloadBackup(path: string, password: string) {
    const f = await this.fetchFile(path, { password });
    saveToComputer(f.blob, f.fileName);
  }

  /**
   * Deleting a restaurant: closes it and returns its backup file (not yet saved).
   * The caller saves it, then finishes with the file's SHA-256.
   */
  startTenantDelete = (id: string, confirmName: string, password: string) => this.fetchFile(`tenants/${id}/delete/start`, { confirmName, password });
  finishTenantDelete = (id: string, sha256: string) => this.post<{ name: string; slug: string; rows: number }>(`/tenants/${id}/delete/finish`, { sha256 });
  cancelTenantDelete = (id: string) => this.post(`/tenants/${id}/delete/cancel`);

  /** Puts a deleted restaurant back from its backup file. */
  restoreTenant(file: Blob, password: string) {
    return firstValueFrom(this.http.post<RestoreResult>(`${this.base}/restore`, file, {
      headers: { 'Content-Type': 'application/octet-stream', 'X-Confirm-Password': password },
    }));
  }

  /** POST that answers with a file; an error answers as a file too, so it is turned back into the usual error. */
  private async fetchFile(path: string, body: unknown) {
    let res;
    try {
      res = await firstValueFrom(this.http.post(`${this.base}/${path}`, body, { responseType: 'blob', observe: 'response' }));
    } catch (err) {
      if (err instanceof HttpErrorResponse && err.error instanceof Blob) {
        const text = await err.error.text();
        let error: unknown = null;
        try { error = JSON.parse(text); } catch { /* not JSON: keep the generic message */ }
        throw new HttpErrorResponse({ status: err.status, statusText: err.statusText, url: err.url ?? undefined, error });
      }
      throw err;
    }
    return {
      blob: res.body as Blob,
      fileName: /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') ?? '')?.[1] ?? 'dinecore-backup.json.gz',
      headers: res.headers,
    };
  }

  saveEmail = (tenantId: string, body: unknown) => this.put(`/tenants/${tenantId}/email`, body);
  removeEmail = (tenantId: string) => firstValueFrom(this.http.delete<void>(`${this.base}/tenants/${tenantId}/email`));
  testEmail = (tenantId: string, to: string) => this.post<{ ok: boolean; error: string | null }>(`/tenants/${tenantId}/email/test`, { to });
}
