import { AccountSelectComponent } from '../../core/account-select.component';
import { HttpClient, HttpParams } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { toMinor } from '@dinecore/domain';
import { IconComponent, MoneyPipe, PagesComponent, SheetComponent, paged } from '@dinecore/ui';
import { API_URL, BranchStore, ToastService, newIdempotencyKey } from '@dinecore/web-core';
import { TenantFormat, opsError } from '../orders/ops-shared';
import { METHODS, cleanAmount, type PayMethod } from '../expenses/expense-shared';
import { PayrollContext } from './payroll-context';
import { ADJUST_KIND, shiftMonth, type Adjustment, type Payroll } from './payroll-shared';

type Kind = Adjustment['kind'];
interface Line extends Adjustment { userId: string; name: string; roleName: string }

/** Bonuses, deductions and salary advances for a month, across everyone. */
@Component({
  selector: 'dc-payroll-adjustments',
  imports: [AccountSelectComponent, FormsModule, RouterLink, IconComponent, MoneyPipe, SheetComponent, PagesComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './payroll-adjustments.page.html',
  styleUrls: ['./payroll-adjustments.page.scss', './payroll-forms.scss'],
})
export class PayrollAdjustmentsPage {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly toast = inject(ToastService);
  private readonly router = inject(Router);
  private readonly branches = inject(BranchStore);
  private readonly ctx = inject(PayrollContext);
  protected readonly fmt = inject(TenantFormat);
  protected readonly minor = toMinor;
  protected readonly kinds = ADJUST_KIND;
  protected readonly kindList: Kind[] = ['bonus', 'deduction', 'advance'];
  protected readonly methods = METHODS;

  private readonly query = toSignal(inject(ActivatedRoute).queryParamMap, { requireSync: true });
  protected readonly period = computed(() => {
    const p = this.query().get('period');
    return p && /^\d{4}-(0[1-9]|1[0-2])$/.test(p) && p <= this.ctx.thisMonth() ? p : this.ctx.thisMonth();
  });
  protected readonly ctxMonth = this.ctx.thisMonth;
  protected readonly kind = computed(() => (this.query().get('kind') as Kind | null) ?? null);

  protected readonly doc = signal<Payroll | null>(null);
  protected readonly loading = signal(false);
  protected readonly busy = signal(false);
  protected readonly error = signal('');
  protected readonly locked = computed(() => !!this.doc() && this.doc()?.status !== 'draft');

  protected readonly lines = computed<Line[]>(() => (this.doc()?.people ?? [])
    .flatMap((r) => r.detail.adjustments.map((a) => ({ ...a, userId: r.userId, name: r.name, roleName: r.roleName })))
    .sort((a, b) => b.at.localeCompare(a.at)));
  protected readonly shown = computed(() => this.lines().filter((l) => !this.kind() || l.kind === this.kind()));
  protected readonly shownPage = paged(() => this.shown(), () => `${this.period()} ${this.kind()}`);
  protected readonly totals = computed(() => {
    const t: Record<Kind, number> = { bonus: 0, deduction: 0, advance: 0 };
    for (const l of this.lines()) t[l.kind] += toMinor(l.amount);
    return t;
  });

  // Add sheet
  protected readonly adding = signal(false);
  protected readonly who = signal('');
  protected readonly addKind = signal<Kind>('bonus');
  protected readonly amount = signal('');
  protected readonly note = signal('');
  protected readonly method = signal<PayMethod>('cash');
  protected readonly account = signal('');
  private key = newIdempotencyKey();
  // Remove
  protected readonly voiding = signal<string | null>(null);
  protected readonly reason = signal('');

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
      this.doc.set(await firstValueFrom(this.http.get<Payroll>(`${this.api}/api/v1/branches/${b}/payroll`,
        { params: new HttpParams().set('period', this.period()) })));
    } catch (err) {
      this.error.set(opsError(err));
    } finally {
      this.loading.set(false);
    }
  }

  protected go(params: { period?: string; kind?: Kind | null }) {
    void this.router.navigate([], { queryParams: params, queryParamsHandling: 'merge', replaceUrl: true });
  }
  protected move(by: number) {
    const next = shiftMonth(this.period(), by);
    if (next <= this.ctx.thisMonth()) this.go({ period: next });
  }

  protected openAdd() {
    this.who.set(this.doc()?.people[0]?.userId ?? '');
    this.addKind.set(this.kind() ?? 'bonus');
    this.amount.set('');
    this.note.set('');
    this.key = newIdempotencyKey();
    this.adding.set(true);
  }

  protected async add() {
    const amount = cleanAmount(this.amount());
    const person = this.doc()?.people.find((p) => p.userId === this.who());
    if (!person) return this.toast.error('Choose a person.');
    if (!amount || !toMinor(amount)) return this.toast.error('Enter an amount.');
    this.busy.set(true);
    try {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/pay-adjustments`, {
        userId: person.userId, period: this.period(), kind: this.addKind(), amount, note: this.note().trim() || null,
        method: this.addKind() === 'advance' && !this.account() ? this.method() : null,
        accountId: this.addKind() === 'advance' && this.account() ? this.account() : undefined,
      }, { headers: { 'Idempotency-Key': this.key } }));
      this.toast.success(this.addKind() === 'advance'
        ? `Advance recorded for ${person.name} · also added to Expenses → Salaries`
        : `${ADJUST_KIND[this.addKind()].label} added for ${person.name}`);
      this.adding.set(false);
      await this.load();
      void this.ctx.reload();
    } catch (err) {
      this.toast.error(opsError(err));
    } finally {
      this.busy.set(false);
    }
  }

  protected async remove(id: string) {
    if (this.reason().trim().length < 3) return;
    this.busy.set(true);
    try {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/pay-adjustments/${id}/void`, { reason: this.reason().trim() }));
      this.toast.success('Removed');
      this.voiding.set(null);
      this.reason.set('');
      await this.load();
      void this.ctx.reload();
    } catch (err) {
      this.toast.error(opsError(err));
    } finally {
      this.busy.set(false);
    }
  }

  protected when(at: string) {
    return new Intl.DateTimeFormat(this.fmt.locale(), { day: 'numeric', month: 'short' }).format(new Date(at));
  }
}
