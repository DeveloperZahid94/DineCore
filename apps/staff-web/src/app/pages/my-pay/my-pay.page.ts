import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { toMinor } from '@dinecore/domain';
import { IconComponent, MoneyPipe, PagesComponent, SheetComponent, paged } from '@dinecore/ui';
import { API_URL, BranchStore, ToastService } from '@dinecore/web-core';
import { TenantFormat, opsError } from '../orders/ops-shared';
import { todayIn } from '../dashboard/shared/format';
import { PayslipComponent } from '../payroll/payslip.component';
import { MyOverviewComponent } from './my-overview.component';
import { LEAVE_KIND, LEAVE_STATUS, hoursLabel, type Leave, type LeaveKind, type PayStatus, type Payslip } from '../payroll/payroll-shared';
import { ModulesStore } from '../../core/modules.store';

interface MyPay {
  name: string;
  month: { label: string; shifts: number; days: number; hours: number; leaveDays: number };
  payType: string | null;
  leave: Leave[];
  payslips: { slipId: string; period: string; label: string; status: PayStatus; net: string; paidOn: string | null }[];
}

/** Every staff member's own page: hours this month, leave requests, payslips. */
@Component({
  selector: 'dc-my-pay-page',
  imports: [FormsModule, IconComponent, MoneyPipe, SheetComponent, PayslipComponent, MyOverviewComponent, PagesComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="dc-page">
      <header class="head">
        <h1><span class="dc-icon-tile dc-icon-tile--brand"><dc-icon name="gauge" [size]="18" /></span>My dashboard</h1>
        <p class="dc-faint">{{ me()?.name }}</p>
      </header>
      <div class="dc-tabs tabs" role="tablist" aria-label="My dashboard">
        <button type="button" role="tab" [attr.aria-selected]="tab() === 'overview'" (click)="tab.set('overview')"><dc-icon name="gauge" [size]="15" />Overview</button>
        @if (modules.has('payroll')) {
          <button type="button" role="tab" [attr.aria-selected]="tab() === 'pay'" (click)="tab.set('pay')"><dc-icon name="wallet" [size]="15" />Pay &amp; leave</button>
        }
      </div>

      @if (tab() === 'overview' || !modules.has('payroll')) {
        <dc-my-overview (askLeave)="tab.set('pay'); asking.set(true)" />
      } @else if (me(); as m) {
        <div class="tiles">
          <div class="tile"><span>{{ m.month.label }}</span><strong>{{ hours(m.month.hours) }}</strong><small>{{ m.month.days }} day{{ m.month.days === 1 ? '' : 's' }} · {{ m.month.shifts }} shift{{ m.month.shifts === 1 ? '' : 's' }}</small></div>
          <div class="tile"><span>Leave this month</span><strong>{{ m.month.leaveDays }}</strong><small>approved day{{ m.month.leaveDays === 1 ? '' : 's' }}</small></div>
          <div class="tile ok"><span>Last payslip</span>
            @if (m.payslips[0]; as p) { <strong>{{ minor(p.net) | money: fmt.currency() : fmt.locale() }}</strong><small>{{ p.label }} · {{ p.status === 'paid' ? 'paid' : 'approved' }}</small> }
            @else { <strong>—</strong><small>none yet</small> }
          </div>
        </div>

        <div class="cols">
          <section class="dc-card">
            <header class="c-head"><h2>Leave</h2>
              <button type="button" class="dc-btn dc-btn--primary dc-btn--sm" (click)="asking.set(!asking())" [attr.aria-expanded]="asking()"><dc-icon name="plus" [size]="14" />Ask for leave</button></header>
            @if (asking()) {
              <form class="ask" (ngSubmit)="request()" novalidate>
                <div class="seg" role="radiogroup" aria-label="Kind of leave">
                  @for (k of kinds; track k) {
                    <button type="button" role="radio" [attr.aria-checked]="kind() === k" [class.on]="kind() === k" (click)="kind.set(k)">{{ leaveKind[k].icon }} {{ leaveKind[k].label }}</button>
                  }
                </div>
                <div class="row2">
                  <label class="dc-field"><span>First day</span><input class="dc-input" type="date" name="from" [ngModel]="from()" (ngModelChange)="setFrom($event)" /></label>
                  <label class="dc-field"><span>Last day</span><input class="dc-input" type="date" name="to" [min]="from()" [ngModel]="to()" (ngModelChange)="to.set($event)" /></label>
                </div>
                <label class="dc-field"><span>Note</span><input class="dc-input" name="note" maxlength="200" placeholder="Optional (reason)" [ngModel]="note()" (ngModelChange)="note.set($event)" /></label>
                <p class="dc-faint small">{{ days() }} day{{ days() === 1 ? '' : 's' }} · your manager approves it.</p>
                <div class="actions"><button type="button" class="dc-btn" (click)="asking.set(false)">Cancel</button>
                  <button type="submit" class="dc-btn dc-btn--primary" [disabled]="busy() || days() < 1"><dc-icon name="send" [size]="15" />Send request</button></div>
              </form>
            }
            <ul class="leave">
              @for (l of leave.items(); track l.id) {
                <li>
                  <span class="ic" aria-hidden="true">{{ leaveKind[l.kind].icon }}</span>
                  <span class="t"><strong>{{ leaveKind[l.kind].label }} · {{ l.days }} day{{ l.days === 1 ? '' : 's' }}</strong>
                    <small>{{ l.from }}@if (l.to !== l.from) { → {{ l.to }} }@if (l.note) { · {{ l.note }} }@if (l.decisionNote) { · “{{ l.decisionNote }}” }</small></span>
                  <span class="dc-badge {{ leaveStatus[l.status].badge }}">{{ leaveStatus[l.status].label }}</span>
                  @if (l.status === 'pending') { <button type="button" class="dc-btn dc-btn--ghost dc-btn--sm" (click)="cancel(l)" [disabled]="busy()">Cancel</button> }
                </li>
              } @empty { <li class="dc-faint none">No leave yet.</li> }
            </ul>
            <dc-pages [of]="leave" label="Leave pages" />
          </section>

          <section class="dc-card">
            <header class="c-head"><h2>Payslips</h2></header>
            <ul class="slips">
              @for (p of slips.items(); track p.slipId) {
                <li><button type="button" (click)="open(p.slipId)">
                  <span class="t"><strong>{{ p.label }}</strong><small>{{ p.status === 'paid' ? 'Paid ' + (p.paidOn ?? '') : 'Approved, payment coming' }}</small></span>
                  <span class="amt">{{ minor(p.net) | money: fmt.currency() : fmt.locale() }}</span><dc-icon name="chevronRight" [size]="16" />
                </button></li>
              } @empty { <li class="dc-faint none">Your payslips appear here once a month's pay is approved.</li> }
            </ul>
            <dc-pages [of]="slips" label="Payslip pages" />
          </section>
        </div>
      } @else {
        <div class="dc-skeleton" style="height: 300px"></div>
      }
    </section>

    <dc-sheet [open]="!!slip()" [wide]="true" label="Payslip" (closed)="slip.set(null)">
      @if (slip(); as s) {
        <div class="sheet">
          <dc-payslip #slipView [slip]="s" />
          <div class="actions"><button type="button" class="dc-btn" (click)="slip.set(null)">Close</button>
            <button type="button" class="dc-btn dc-btn--primary" (click)="slipView.print()"><dc-icon name="print" [size]="16" />Print / save as PDF</button></div>
        </div>
      }
    </dc-sheet>
  `,
  styles: `
    :host { display: block; }
    .tabs { margin-bottom: var(--dc-space-4); button { display: inline-flex; align-items: center; gap: 7px; min-height: 44px; } }
    .head { display: flex; align-items: baseline; flex-wrap: wrap; gap: 6px 14px; margin-bottom: var(--dc-space-3);
      h1 { display: flex; align-items: center; gap: 12px; font-size: var(--dc-text-xl); } }
    .tiles { display: grid; gap: 10px; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); margin-bottom: var(--dc-space-4); }
    .tile { --c: var(--dc-text); display: flex; flex-direction: column; gap: 2px; padding: 12px 16px; border-radius: var(--dc-radius-md);
      border: 1px solid var(--dc-border); background: var(--dc-glass);
      span { font-size: 0.68rem; font-weight: 800; letter-spacing: 0.1em; text-transform: uppercase; color: var(--dc-text-faint); }
      strong { font: 600 var(--dc-text-xl) / 1.2 var(--dc-font-display); color: var(--c); font-variant-numeric: tabular-nums; }
      small { font-size: var(--dc-text-xs); color: var(--dc-text-muted); } &.ok { --c: var(--dc-success); } }
    .cols { display: grid; gap: var(--dc-space-4); grid-template-columns: 1fr; }
    @media (min-width: 1000px) { .cols { grid-template-columns: 1.2fr 1fr; } }
    .c-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: var(--dc-space-3);
      h2 { font-size: var(--dc-text-lg); } .dc-btn { min-height: 40px; } }
    .ask { display: flex; flex-direction: column; gap: var(--dc-space-3); padding: var(--dc-space-4); margin-bottom: var(--dc-space-3);
      border-radius: var(--dc-radius-md); border: 1px solid var(--dc-border); background: var(--dc-surface-2); .dc-input { min-height: 44px; } }
    .seg { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 4px; padding: 4px; border-radius: var(--dc-radius-md);
      border: 1px solid var(--dc-border); background: var(--dc-surface);
      button { min-height: 44px; border: 0; border-radius: calc(var(--dc-radius-md) - 4px); background: none; color: var(--dc-text-muted);
        font: 800 var(--dc-text-xs) var(--dc-font-sans); cursor: pointer; &.on { background: var(--dc-text); color: var(--dc-bg); } } }
    .row2 { display: grid; gap: var(--dc-space-3); grid-template-columns: repeat(auto-fit, minmax(min(160px, 100%), 1fr)); }
    .small { font-size: var(--dc-text-xs); }
    .actions { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; > .dc-btn { min-height: 44px; } }
    .leave, .slips { list-style: none; margin: 0; padding: 0; }
    .leave li { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; padding: 10px 0; border-top: 1px solid var(--dc-border);
      .ic { font-size: 1.3rem; } .t { flex: 1; min-width: 0; display: flex; flex-direction: column; small { color: var(--dc-text-faint); font-size: var(--dc-text-xs); } } }
    .slips button { width: 100%; display: flex; align-items: center; gap: 10px; min-height: 56px; padding: 8px 4px; border: 0; border-top: 1px solid var(--dc-border);
      background: none; color: inherit; text-align: left; cursor: pointer; &:hover { background: var(--dc-surface-2); }
      .t { flex: 1; display: flex; flex-direction: column; small { color: var(--dc-text-faint); font-size: var(--dc-text-xs); } }
      .amt { font-weight: 800; font-variant-numeric: tabular-nums; } }
    .none { padding: 10px 0; font-size: var(--dc-text-sm); }
    .sheet { display: flex; flex-direction: column; gap: var(--dc-space-4); padding: var(--dc-space-6) var(--dc-gutter) var(--dc-space-5); }
  `,
})
export class MyPayPage {
  protected readonly modules = inject(ModulesStore);
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly toast = inject(ToastService);
  private readonly branches = inject(BranchStore);
  protected readonly fmt = inject(TenantFormat);
  protected readonly minor = toMinor;
  protected readonly hours = hoursLabel;
  protected readonly leaveKind = LEAVE_KIND;
  protected readonly leaveStatus = LEAVE_STATUS;
  protected readonly kinds: LeaveKind[] = ['paid', 'sick', 'unpaid'];

  protected readonly me = signal<MyPay | null>(null);
  protected readonly leave = paged(() => this.me()?.leave);
  protected readonly slips = paged(() => this.me()?.payslips);
  protected readonly tab = signal<'overview' | 'pay'>('overview');
  protected readonly busy = signal(false);
  protected readonly asking = signal(false);
  protected readonly kind = signal<LeaveKind>('paid');
  private readonly today = todayIn(this.branches.current()?.timezone ?? 'UTC');
  protected readonly from = signal(this.today);
  protected readonly to = signal(this.today);
  protected readonly note = signal('');
  protected readonly days = computed(() => {
    const a = Date.parse(this.from());
    const b = Date.parse(this.to());
    return Number.isNaN(a) || Number.isNaN(b) || b < a ? 0 : Math.round((b - a) / 86_400_000) + 1;
  });
  protected readonly slip = signal<Payslip | null>(null);

  constructor() {
    void this.fmt.load();
    void this.load();
  }

  async load() {
    try {
      this.me.set(await firstValueFrom(this.http.get<MyPay>(`${this.api}/api/v1/me/pay`)));
    } catch (err) {
      this.toast.error(opsError(err));
    }
  }

  protected setFrom(v: string) {
    this.from.set(v);
    if (this.to() < v) this.to.set(v);
  }

  protected async request() {
    const branchId = this.branches.currentId();
    if (!branchId || this.days() < 1) return;
    this.busy.set(true);
    try {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/me/leave`, {
        branchId, kind: this.kind(), from: this.from(), to: this.to(), note: this.note().trim() || null,
      }));
      this.toast.success('Leave requested · your manager will see it');
      this.asking.set(false);
      this.note.set('');
      await this.load();
    } catch (err) {
      this.toast.error(opsError(err));
    } finally {
      this.busy.set(false);
    }
  }

  protected async cancel(l: Leave) {
    this.busy.set(true);
    try {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/me/leave/${l.id}/cancel`, {}));
      this.toast.success('Request cancelled');
      await this.load();
    } catch (err) {
      this.toast.error(opsError(err));
    } finally {
      this.busy.set(false);
    }
  }

  protected async open(slipId: string) {
    try {
      this.slip.set(await firstValueFrom(this.http.get<Payslip>(`${this.api}/api/v1/me/payslips/${slipId}`)));
    } catch (err) {
      this.toast.error(opsError(err));
    }
  }
}
