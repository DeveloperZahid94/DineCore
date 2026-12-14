import { HttpClient, HttpParams } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { toMinor } from '@dinecore/domain';
import { IconComponent, MoneyPipe, SheetComponent } from '@dinecore/ui';
import { API_URL, BranchStore, ToastService, newIdempotencyKey } from '@dinecore/web-core';
import { TenantFormat, opsError } from '../orders/ops-shared';
import { todayIn } from '../dashboard/shared/format';
import { downloadCsv } from '../dashboard/shared/csv';
import { METHODS, cleanAmount, type PayMethod } from '../expenses/expense-shared';
import { PayslipComponent } from './payslip.component';
import {
  ADJUST_KIND, PAY_TYPE, hoursLabel, shiftMonth, type Adjustment, type PayPerson, type PayRow, type PayType, type Payroll, type Payslip,
} from './payroll-shared';

interface SettingsDraft {
  payType: PayType; rate: string; overtimeAfter: string; overtimeRate: string; commissionPct: string; fiveStarBonus: string; paidLeavePerYear: string;
}

/**
 * Monthly payroll for a branch: pay worked out from shifts (plus commission
 * and 5-star bonuses), bonuses / deductions / advances, approve -> pay,
 * printable payslips.
 */
@Component({
  selector: 'dc-payroll-page',
  imports: [FormsModule, IconComponent, MoneyPipe, SheetComponent, PayslipComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './payroll.page.html',
  styleUrl: './payroll.page.scss',
})
export class PayrollPage {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly toast = inject(ToastService);
  protected readonly branches = inject(BranchStore);
  protected readonly fmt = inject(TenantFormat);
  protected readonly minor = toMinor;
  protected readonly payType = PAY_TYPE;
  protected readonly kinds = ADJUST_KIND;
  protected readonly methods = METHODS;
  protected readonly hours = hoursLabel;
  protected readonly payTypes: PayType[] = ['monthly', 'daily', 'hourly'];
  protected readonly kindList: Adjustment['kind'][] = ['bonus', 'deduction', 'advance'];

  protected readonly tz = computed(() => this.branches.current()?.timezone ?? 'UTC');
  protected readonly thisMonth = computed(() => todayIn(this.tz()).slice(0, 7));
  protected readonly period = signal(todayIn(this.tz()).slice(0, 7));
  protected readonly doc = signal<Payroll | null>(null);
  protected readonly people = signal<PayPerson[]>([]);
  protected readonly loading = signal(false);
  protected readonly busy = signal(false);
  protected readonly error = signal('');

  /** Everyone on this branch's payroll, with their row for the month (if paid here). */
  protected readonly rows = computed(() => {
    const byUser = new Map((this.doc()?.people ?? []).map((r) => [r.userId, r]));
    const list = this.people().map((p) => ({ person: p, row: byUser.get(p.userId) ?? null }));
    // Approved months keep people who have since left (their slip is frozen).
    for (const r of this.doc()?.people ?? []) {
      if (!list.some((x) => x.person.userId === r.userId)) {
        list.push({ person: { userId: r.userId, name: r.name, role: '', roleName: r.roleName, status: 'active', pay: null }, row: r });
      }
    }
    return list;
  });
  protected readonly locked = computed(() => this.doc()?.status !== 'draft');

  // Pay settings sheet
  protected readonly settingsFor = signal<PayPerson | null>(null);
  protected draft: SettingsDraft = this.blankDraft();
  // Adjustments sheet
  protected readonly adjustFor = signal<{ person: PayPerson; row: PayRow | null } | null>(null);
  protected readonly adjKind = signal<Adjustment['kind']>('bonus');
  protected readonly adjAmount = signal('');
  protected readonly adjNote = signal('');
  protected readonly adjMethod = signal<PayMethod>('cash');
  protected readonly voidingAdj = signal<string | null>(null);
  protected readonly voidReason = signal('');
  private adjKey = newIdempotencyKey();
  // Approve / pay / reopen
  protected readonly confirmApprove = signal(false);
  protected readonly paying = signal(false);
  protected readonly payMethod = signal<PayMethod>('bank');
  protected readonly payDay = signal('');
  protected readonly reopening = signal(false);
  protected readonly reopenReason = signal('');
  // Payslip
  protected readonly slip = signal<Payslip | null>(null);
  private readonly slipView = viewChild<PayslipComponent>('slipView');

  constructor() {
    void this.fmt.load();
    effect(() => {
      this.branches.currentId();
      this.period();
      untracked(() => void this.load());
    });
  }

  async load() {
    const b = this.branches.currentId();
    if (!b) return;
    this.loading.set(true);
    this.error.set('');
    try {
      const [doc, people] = await Promise.all([
        firstValueFrom(this.http.get<Payroll>(`${this.api}/api/v1/branches/${b}/payroll`, { params: new HttpParams().set('period', this.period()) })),
        firstValueFrom(this.http.get<PayPerson[]>(`${this.api}/api/v1/branches/${b}/pay-settings`)),
      ]);
      this.doc.set(doc);
      this.people.set(people);
    } catch (err) {
      this.error.set(opsError(err));
    } finally {
      this.loading.set(false);
    }
  }

  protected move(by: number) {
    const next = shiftMonth(this.period(), by);
    if (next <= this.thisMonth()) this.period.set(next);
  }

  // ---------------------------------------------------------------- pay settings
  private blankDraft(): SettingsDraft {
    return { payType: 'monthly', rate: '', overtimeAfter: '', overtimeRate: '', commissionPct: '', fiveStarBonus: '', paidLeavePerYear: '' };
  }

  protected openSettings(p: PayPerson) {
    const s = p.pay;
    this.draft = s
      ? { payType: s.payType, rate: s.rate, overtimeAfter: s.overtimeAfter == null ? '' : String(s.overtimeAfter),
          overtimeRate: s.overtimeRate ?? '', commissionPct: s.commissionPct === '0.00' ? '' : s.commissionPct,
          fiveStarBonus: s.fiveStarBonus === '0.00' ? '' : s.fiveStarBonus,
          paidLeavePerYear: s.paidLeavePerYear ? String(s.paidLeavePerYear) : '' }
      : { ...this.blankDraft(), payType: p.role === 'waiter' || p.role === 'chef' ? 'daily' : 'monthly' };
    this.settingsFor.set(p);
  }

  protected async saveSettings() {
    const p = this.settingsFor();
    const rate = cleanAmount(this.draft.rate);
    if (!p || !rate) return this.toast.error('Enter the pay rate.');
    this.busy.set(true);
    try {
      await firstValueFrom(this.http.put(`${this.api}/api/v1/staff/${p.userId}/pay`, {
        branchId: this.branches.currentId(), payType: this.draft.payType, rate,
        overtimeAfter: String(this.draft.overtimeAfter ?? '').trim() || null,
        overtimeRate: cleanAmount(this.draft.overtimeRate) ?? null,
        commissionPct: String(this.draft.commissionPct ?? '').trim() || null,
        fiveStarBonus: cleanAmount(this.draft.fiveStarBonus) ?? null,
        paidLeavePerYear: String(this.draft.paidLeavePerYear ?? '').trim() || null,
        version: p.pay?.version ?? null,
      }));
      this.toast.success(`Pay saved for ${p.name}`);
      this.settingsFor.set(null);
      await this.load();
    } catch (err) {
      this.toast.error(opsError(err));
    } finally {
      this.busy.set(false);
    }
  }

  // ---------------------------------------------------------------- adjustments
  protected openAdjust(person: PayPerson, row: PayRow | null) {
    this.adjustFor.set({ person, row });
    this.adjKind.set('bonus');
    this.adjAmount.set('');
    this.adjNote.set('');
    this.voidingAdj.set(null);
    this.adjKey = newIdempotencyKey();
  }

  protected async addAdjustment() {
    const a = this.adjustFor();
    const amount = cleanAmount(this.adjAmount());
    if (!a || !amount || !toMinor(amount)) return this.toast.error('Enter an amount.');
    this.busy.set(true);
    try {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/pay-adjustments`, {
        userId: a.person.userId, period: this.period(), kind: this.adjKind(), amount, note: this.adjNote().trim() || null,
        method: this.adjKind() === 'advance' ? this.adjMethod() : null,
      }, { headers: { 'Idempotency-Key': this.adjKey } }));
      this.adjKey = newIdempotencyKey();
      this.toast.success(this.adjKind() === 'advance'
        ? `Advance recorded for ${a.person.name} · also added to Expenses → Salaries`
        : `${ADJUST_KIND[this.adjKind()].label} added for ${a.person.name}`);
      this.adjAmount.set('');
      this.adjNote.set('');
      await this.load();
      this.refreshAdjust();
    } catch (err) {
      this.toast.error(opsError(err));
    } finally {
      this.busy.set(false);
    }
  }

  protected async voidAdjustment(id: string) {
    if (this.voidReason().trim().length < 3) return;
    this.busy.set(true);
    try {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/pay-adjustments/${id}/void`, { reason: this.voidReason().trim() }));
      this.toast.success('Removed');
      this.voidingAdj.set(null);
      this.voidReason.set('');
      await this.load();
      this.refreshAdjust();
    } catch (err) {
      this.toast.error(opsError(err));
    } finally {
      this.busy.set(false);
    }
  }

  private refreshAdjust() {
    const a = this.adjustFor();
    if (!a) return;
    const row = this.doc()?.people.find((r) => r.userId === a.person.userId) ?? null;
    this.adjustFor.set({ person: a.person, row });
  }

  // ---------------------------------------------------------------- approve / pay / reopen
  protected async approve() {
    const b = this.branches.currentId();
    if (!b) return;
    this.busy.set(true);
    try {
      this.doc.set(await firstValueFrom(this.http.post<Payroll>(`${this.api}/api/v1/branches/${b}/payroll/approve`, { period: this.period() })));
      this.toast.success('Approved · payslips are ready');
      this.confirmApprove.set(false);
    } catch (err) {
      this.toast.error(opsError(err));
    } finally {
      this.busy.set(false);
    }
  }

  protected openPay() {
    this.payDay.set(todayIn(this.tz()));
    this.paying.set(true);
  }

  protected async pay() {
    const run = this.doc()?.run;
    if (!run) return;
    this.busy.set(true);
    try {
      this.doc.set(await firstValueFrom(this.http.post<Payroll>(`${this.api}/api/v1/pay-runs/${run.id}/pay`, {
        version: run.version, method: this.payMethod(), paidOn: this.payDay() || undefined,
      })));
      this.toast.success('Salaries paid · recorded in Expenses → Salaries');
      this.paying.set(false);
    } catch (err) {
      this.toast.error(opsError(err));
    } finally {
      this.busy.set(false);
    }
  }

  protected async reopen() {
    const run = this.doc()?.run;
    if (!run || this.reopenReason().trim().length < 3) return;
    this.busy.set(true);
    try {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/pay-runs/${run.id}/reopen`, { reason: this.reopenReason().trim() }));
      this.toast.success('Reopened · you can change it again');
      this.reopening.set(false);
      this.reopenReason.set('');
      await this.load();
    } catch (err) {
      this.toast.error(opsError(err));
    } finally {
      this.busy.set(false);
    }
  }

  // ---------------------------------------------------------------- payslips & export
  protected async openSlip(row: PayRow) {
    if (!row.slipId) return;
    try {
      this.slip.set(await firstValueFrom(this.http.get<Payslip>(`${this.api}/api/v1/payslips/${row.slipId}`)));
    } catch (err) {
      this.toast.error(opsError(err));
    }
  }

  protected printSlip() {
    this.slipView()?.print();
  }

  protected exportCsv() {
    const d = this.doc();
    if (!d) return;
    downloadCsv(`dinecore-payroll-${d.period.slice(0, 7)}.csv`,
      ['Name', 'Role', 'Pay', 'Rate', 'Days', 'Hours', 'Overtime hours', 'Basic', 'Overtime', 'Commission', '5-star bonus', 'Bonuses',
        'Deductions', 'Advances', 'Gross', 'Net', 'Status'],
      d.people.map((r) => [r.name, r.roleName, PAY_TYPE[r.payType].label, r.rate, r.days, r.hours, r.overtimeHours, r.basePay, r.overtimePay,
        r.commission, r.ratingBonus, r.bonuses, r.deductions, r.advances, r.gross, r.net, d.status]));
  }

  protected incentives(r: PayRow) {
    return toMinor(r.commission) + toMinor(r.ratingBonus) + toMinor(r.bonuses) + toMinor(r.leavePay);
  }

  protected minus(r: PayRow) {
    return toMinor(r.deductions) + toMinor(r.advances) + toMinor(r.leaveDeduction);
  }
}
