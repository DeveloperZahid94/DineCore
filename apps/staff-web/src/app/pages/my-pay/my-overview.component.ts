import { HttpClient, HttpParams } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, output, signal, untracked } from '@angular/core';
import { DatePipe } from '@angular/common';
import { firstValueFrom } from 'rxjs';
import { toMinor } from '@dinecore/domain';
import { IconComponent, MoneyPipe, PagesComponent, paged } from '@dinecore/ui';
import { API_URL, BranchStore, RealtimeService, ToastService } from '@dinecore/web-core';
import { TenantFormat, opsError } from '../orders/ops-shared';
import { money, relativeTime } from '../dashboard/shared/format';
import { ColumnChartComponent, type ChartPoint } from '../dashboard/shared/charts';
import { LEAVE_KIND, hoursLabel, type LeaveKind } from '../payroll/payroll-shared';
import { ModulesStore } from '../../core/modules.store';

interface Dash {
  name: string; roleName: string;
  today: { date: string; onShift: boolean; shiftStartedAt: string | null; hours: number; tables: number; orders: number; sales: string;
           calls: number; avgResponse: number | null; rating: number | null; reviews: number; openTables: number };
  month: { label: string; hours: number; days: number; tables: number; orders: number; sales: string; calls: number;
           avgResponse: number | null; rating: number | null; reviews: number; fiveStar: number };
  daily: { day: string; hours: number; tables: number; orders: number; sales: string; calls: number; onLeave: boolean }[];
  rewards: { hasPay: boolean; bonuses: { amount: string; note: string | null; at: string; by: string | null }[]; bonusMonth: string;
             commission: string; commissionPct: string; ratingBonus: string; fiveStarBonus: string; payType: string | null; estimatedNet: string | null };
  leave: { perYear: number; earned: number; taken: number; remaining: number; unpaidTaken: number; pending: number;
           next: { kind: LeaveKind; from: string; to: string } | null };
  messages: { id: string; body: string; at: string; toAll: boolean; from: string; fromRole: string; branch: string; read: boolean }[];
}
type Metric = 'hours' | 'orders' | 'tables' | 'sales';

/** A staff member's own numbers: today, this month day by day, rewards, leave, messages. */
@Component({
  selector: 'dc-my-overview',
  imports: [IconComponent, MoneyPipe, DatePipe, ColumnChartComponent, PagesComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (d(); as d) {
      @if (d.messages.length) {
        <section class="dc-card msgs" [class.has-new]="unread().length">
          <header class="c-head"><h2><dc-icon name="mail" [size]="18" />Messages
            @if (unread().length) { <span class="count">{{ unread().length }} new</span> }</h2>
            @if (unread().length > 1) { <button type="button" class="dc-btn dc-btn--sm" (click)="read(unreadIds())">Mark all read</button> }</header>
          <ul>
            @for (m of messages.items(); track m.id) {
              <li [class.new]="!m.read">
                <span class="av" aria-hidden="true">{{ m.from.charAt(0) }}</span>
                <div class="mb">
                  <p class="meta"><strong>{{ m.from }}</strong> · {{ m.fromRole }} · {{ ago(m.at) }}{{ m.toAll ? ' · to everyone' : ' · to you' }}</p>
                  <p class="body">{{ m.body }}</p>
                </div>
                @if (!m.read) { <button type="button" class="dc-btn dc-btn--primary dc-btn--sm" (click)="read([m.id])"><dc-icon name="check" [size]="14" />Got it</button> }
              </li>
            }
          </ul>
          <dc-pages [of]="messages" label="Message pages" />
          @if (d.messages.length > 3 && !allMessages()) { <button type="button" class="more" (click)="allMessages.set(true)">Show older messages</button> }
        </section>
      }

      <h2 class="sec">Today <span class="dc-faint">{{ d.today.date | date: 'EEEE d MMM' }}</span></h2>
      <div class="tiles">
        <div class="tile" [class.on]="d.today.onShift"><span>Shift</span>
          <strong>{{ d.today.onShift ? 'On shift' : 'Off' }}</strong>
          <small>@if (d.today.shiftStartedAt) { since {{ d.today.shiftStartedAt | date: 'h:mm a' }} } @else { tap Start shift at the top }</small></div>
        <div class="tile"><span>Hours</span><strong>{{ hours(d.today.hours) }}</strong><small>worked today</small></div>
        <div class="tile"><span>Tables</span><strong>{{ d.today.tables }}</strong><small>{{ d.today.openTables }} open now</small></div>
        <div class="tile"><span>Orders</span><strong>{{ d.today.orders }}</strong><small>on your tables</small></div>
        <div class="tile ok"><span>Sales</span><strong>{{ minor(d.today.sales) | money: fmt.currency() : fmt.locale() }}</strong><small>paid on your tables</small></div>
        <div class="tile"><span>Calls</span><strong>{{ d.today.calls }}</strong><small>@if (d.today.avgResponse !== null) { {{ secs(d.today.avgResponse) }} to answer } @else { answered }</small></div>
        <div class="tile star"><span>Rating</span><strong>{{ d.today.rating !== null ? '★ ' + d.today.rating : '—' }}</strong><small>{{ d.today.reviews }} review{{ d.today.reviews === 1 ? '' : 's' }}</small></div>
      </div>

      <h2 class="sec">{{ d.month.label }}</h2>
      <div class="tiles month">
        <div class="tile"><span>Hours</span><strong>{{ hours(d.month.hours) }}</strong><small>{{ d.month.days }} day{{ d.month.days === 1 ? '' : 's' }} worked</small></div>
        <div class="tile"><span>Tables</span><strong>{{ d.month.tables }}</strong><small>served</small></div>
        <div class="tile"><span>Orders</span><strong>{{ d.month.orders }}</strong><small>taken</small></div>
        <div class="tile ok"><span>Sales</span><strong>{{ minor(d.month.sales) | money: fmt.currency() : fmt.locale() }}</strong><small>on your tables</small></div>
        <div class="tile star"><span>Rating</span><strong>{{ d.month.rating !== null ? '★ ' + d.month.rating : '—' }}</strong><small>{{ d.month.fiveStar }} five-star</small></div>
      </div>

      <section class="dc-card">
        <header class="c-head"><h2>Day by day</h2>
          <div class="seg" role="radiogroup" aria-label="Show">
            @for (m of metrics; track m[0]) {
              <button type="button" role="radio" [attr.aria-checked]="metric() === m[0]" [class.on]="metric() === m[0]" (click)="metric.set(m[0])">{{ m[1] }}</button>
            }
          </div></header>
        <dc-column-chart [points]="points()" [ariaLabel]="'My ' + metric() + ' per day'" labelHeader="Day" [valueHeader]="metric()" [format]="format()"
                         emptyText="Nothing yet this month." [height]="200" />
        <details class="days">
          <summary>See every day</summary>
          <div class="dc-table-wrap">
            <table class="dc-table">
              <thead><tr><th scope="col">Day</th><th scope="col" class="num">Hours</th><th scope="col" class="num">Tables</th>
                <th scope="col" class="num">Orders</th><th scope="col" class="num">Sales</th></tr></thead>
              <tbody>
                @for (x of days.items(); track x.day) {
                  <tr [class.idle]="!x.hours && !x.orders">
                    <td>{{ x.day | date: 'EEE d' }}@if (x.onLeave) { <span class="leave-tag">on leave</span> }</td>
                    <td class="num">{{ x.hours ? hours(x.hours) : '—' }}</td><td class="num">{{ x.tables || '—' }}</td>
                    <td class="num">{{ x.orders || '—' }}</td>
                    <td class="num">{{ minor(x.sales) ? (minor(x.sales) | money: fmt.currency() : fmt.locale()) : '—' }}</td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
          <dc-pages [of]="days" label="Day pages" />
        </details>
      </section>

      <div class="two">
        <section class="dc-card">
          <header class="c-head"><h2><dc-icon name="trophy" [size]="18" />Rewards</h2></header>
          @if (d.rewards.hasPay) {
            <dl class="facts">
              <div><dt>Bonuses this month</dt><dd>{{ minor(d.rewards.bonusMonth) | money: fmt.currency() : fmt.locale() }}</dd></div>
              @if (minor(d.rewards.commissionPct)) { <div><dt>Commission ({{ pct(d.rewards.commissionPct) }}% of sales)</dt><dd>{{ minor(d.rewards.commission) | money: fmt.currency() : fmt.locale() }}</dd></div> }
              @if (minor(d.rewards.fiveStarBonus)) { <div><dt>5-star bonus ({{ d.month.fiveStar }} × {{ minor(d.rewards.fiveStarBonus) | money: fmt.currency() : fmt.locale() }})</dt><dd>{{ minor(d.rewards.ratingBonus) | money: fmt.currency() : fmt.locale() }}</dd></div> }
              @if (d.rewards.estimatedNet !== null) { <div class="est"><dt>Pay so far this month (estimate)</dt><dd>{{ minor(d.rewards.estimatedNet!) | money: fmt.currency() : fmt.locale() }}</dd></div> }
            </dl>
          }
          <ul class="bonus">
            @for (b of bonuses.items(); track b.at) {
              <li><span class="amt">+{{ minor(b.amount) | money: fmt.currency() : fmt.locale() }}</span>
                <span class="t">{{ b.note || 'Bonus' }}<small>{{ b.at | date: 'd MMM' }}@if (b.by) { · from {{ b.by }} }</small></span></li>
            } @empty { <li class="dc-faint none">No bonuses yet this year. Great service and 5-star reviews count!</li> }
          </ul>
          <dc-pages [of]="bonuses" label="Bonus pages" />
        </section>

        @if (modules.has('payroll')) {
        <section class="dc-card">
          <header class="c-head"><h2><dc-icon name="calendar" [size]="18" />Leave {{ d.today.date.slice(0, 4) }}</h2>
            <button type="button" class="dc-btn dc-btn--sm" (click)="askLeave.emit()"><dc-icon name="plus" [size]="14" />Ask for leave</button></header>
          <div class="leave-bal">
            <div><strong>{{ d.leave.earned }}</strong><span>earned</span></div>
            <div><strong>{{ d.leave.taken }}</strong><span>taken</span></div>
            <div class="rem"><strong>{{ d.leave.remaining }}</strong><span>left</span></div>
          </div>
          @if (d.leave.perYear) {
            <div class="bar" role="img" [attr.aria-label]="d.leave.taken + ' of ' + d.leave.earned + ' days used'">
              <span [style.width.%]="d.leave.earned ? Math.min(100, (d.leave.taken / d.leave.earned) * 100) : 0"></span></div>
            <p class="dc-faint small">You earn {{ d.leave.perYear }} paid days a year, a little each day. Paid and sick days count as taken.</p>
          } @else {
            <p class="dc-faint small">No paid leave allowance set yet — ask your manager.</p>
          }
          <p class="small">@if (d.leave.unpaidTaken) { {{ d.leave.unpaidTaken }} unpaid day{{ d.leave.unpaidTaken === 1 ? '' : 's' }} this year · }
            @if (d.leave.pending) { <b>{{ d.leave.pending }} request{{ d.leave.pending === 1 ? '' : 's' }} waiting</b> · }
            @if (d.leave.next; as n) { next: {{ leaveKind[n.kind].label }} {{ n.from | date: 'd MMM' }}@if (n.to !== n.from) { – {{ n.to | date: 'd MMM' }} } }</p>
        </section>
        }
      </div>
    } @else {
      <div class="dc-skeleton" style="height: 360px"></div>
    }
  `,
  styles: `
    :host { display: flex; flex-direction: column; gap: var(--dc-space-4); }
    .sec { display: flex; align-items: baseline; gap: 10px; font-size: var(--dc-text-lg); margin: 0;
      span { font: 600 var(--dc-text-sm) var(--dc-font-sans); } }
    .tiles { display: grid; gap: 10px; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); }
    .tile { --c: var(--dc-text); display: flex; flex-direction: column; gap: 2px; padding: 12px 14px; border-radius: var(--dc-radius-md);
      border: 1px solid var(--dc-border); background: var(--dc-glass); box-shadow: var(--dc-highlight);
      span { font-size: 0.66rem; font-weight: 800; letter-spacing: 0.1em; text-transform: uppercase; color: var(--dc-text-faint); }
      strong { font: 600 var(--dc-text-xl) / 1.2 var(--dc-font-display); color: var(--c); font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
      small { font-size: var(--dc-text-xs); color: var(--dc-text-muted); }
      &.ok { --c: var(--dc-success); } &.star { --c: var(--dc-warning); }
      &.on { --c: var(--dc-violet); border-color: color-mix(in oklab, var(--dc-violet) 45%, transparent); } }
    .c-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; margin-bottom: var(--dc-space-3);
      h2 { display: flex; align-items: center; gap: 8px; font-size: var(--dc-text-lg); } .dc-btn { min-height: 40px; } }
    .count { padding: 2px 9px; border-radius: 999px; font: 900 var(--dc-text-xs) var(--dc-font-sans); background: var(--dc-brand); color: var(--dc-brand-ink); }
    .msgs { &.has-new { border-color: color-mix(in oklab, var(--dc-brand) 50%, var(--dc-border)); }
      ul { list-style: none; margin: 0; padding: 0; }
      li { display: flex; align-items: flex-start; gap: 12px; padding: 12px 0; border-top: 1px solid var(--dc-border); }
      li.new .body { font-weight: 700; color: var(--dc-text); }
      .av { display: grid; place-items: center; width: 36px; height: 36px; flex: none; border-radius: 10px; font-weight: 900;
        color: var(--dc-brand-2); background: color-mix(in oklab, var(--dc-brand) 16%, transparent); }
      .mb { flex: 1; min-width: 0; } .meta { margin: 0; font-size: var(--dc-text-xs); color: var(--dc-text-faint); }
      .body { margin: 2px 0 0; color: var(--dc-text-muted); white-space: pre-wrap; overflow-wrap: anywhere; }
      .dc-btn { min-height: 40px; } }
    .more { min-height: 40px; border: 0; background: none; color: var(--dc-brand-2); font-weight: 800; cursor: pointer; }
    .seg { display: inline-flex; gap: 4px; padding: 4px; border-radius: 999px; border: 1px solid var(--dc-border); background: var(--dc-surface);
      button { min-height: 36px; padding: 0 12px; border: 0; border-radius: 999px; background: none; color: var(--dc-text-muted); font-weight: 800;
        font-size: var(--dc-text-xs); cursor: pointer; &.on { background: var(--dc-text); color: var(--dc-bg); } } }
    .days { margin-top: var(--dc-space-3); summary { cursor: pointer; font-weight: 800; font-size: var(--dc-text-sm); color: var(--dc-text-muted); min-height: 32px; }
      tr.idle td { color: var(--dc-text-faint); }
      .leave-tag { margin-left: 6px; padding: 1px 7px; border-radius: 6px; font-size: 0.68rem; font-weight: 800;
        color: var(--dc-info); background: color-mix(in oklab, var(--dc-info) 14%, transparent); } }
    .two { display: grid; gap: var(--dc-space-4); grid-template-columns: 1fr; }
    @media (min-width: 1000px) { .two { grid-template-columns: 1fr 1fr; } }
    .facts { margin: 0 0 var(--dc-space-3); display: flex; flex-direction: column; gap: 6px;
      div { display: flex; justify-content: space-between; gap: 12px; font-size: var(--dc-text-sm); }
      dt { color: var(--dc-text-muted); } dd { margin: 0; font-weight: 800; font-variant-numeric: tabular-nums; }
      .est { padding-top: 6px; border-top: 1px solid var(--dc-border); dd { color: var(--dc-success); } } }
    .bonus { list-style: none; margin: 0; padding: 0;
      li { display: flex; align-items: center; gap: 12px; padding: 8px 0; border-top: 1px solid var(--dc-border); }
      .amt { min-width: 96px; font-weight: 900; color: var(--dc-success); font-variant-numeric: tabular-nums; }
      .t { display: flex; flex-direction: column; small { color: var(--dc-text-faint); font-size: var(--dc-text-xs); } } }
    .none { padding: 8px 0; font-size: var(--dc-text-sm); }
    .leave-bal { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-bottom: 10px;
      div { display: flex; flex-direction: column; align-items: center; padding: 10px; border-radius: var(--dc-radius-md); background: var(--dc-surface-2); }
      strong { font: 600 var(--dc-text-2xl) var(--dc-font-display); font-variant-numeric: tabular-nums; }
      span { font-size: var(--dc-text-xs); color: var(--dc-text-faint); font-weight: 800; text-transform: uppercase; letter-spacing: 0.06em; }
      .rem strong { color: var(--dc-success); } }
    .bar { height: 8px; border-radius: 999px; background: var(--dc-surface-3); overflow: hidden; margin-bottom: 8px;
      span { display: block; height: 100%; border-radius: inherit; background: var(--dc-info); } }
    .small { font-size: var(--dc-text-xs); margin: 4px 0 0; }
  `,
})
export class MyOverviewComponent {
  protected readonly modules = inject(ModulesStore);
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly toast = inject(ToastService);
  private readonly branches = inject(BranchStore);
  protected readonly fmt = inject(TenantFormat);
  protected readonly minor = toMinor;
  protected readonly hours = hoursLabel;
  protected readonly leaveKind = LEAVE_KIND;
  protected readonly Math = Math;
  protected readonly metrics: [Metric, string][] = [['hours', 'Hours'], ['orders', 'Orders'], ['tables', 'Tables'], ['sales', 'Sales']];
  readonly askLeave = output<void>();

  protected readonly d = signal<Dash | null>(null);
  protected readonly metric = signal<Metric>('hours');
  protected readonly allMessages = signal(false);
  protected readonly unread = computed(() => (this.d()?.messages ?? []).filter((m) => !m.read));
  protected readonly unreadIds = computed(() => this.unread().map((m) => m.id));
  protected readonly shownMessages = computed(() => {
    const all = this.d()?.messages ?? [];
    return this.allMessages() ? all : all.filter((m, i) => !m.read || i < 3).slice(0, Math.max(3, this.unread().length));
  });
  protected readonly messages = paged(() => this.shownMessages());
  protected readonly reversedDays = computed(() => [...(this.d()?.daily ?? [])].reverse());
  protected readonly days = paged(() => this.reversedDays());
  protected readonly bonuses = paged(() => this.d()?.rewards.bonuses);
  protected readonly points = computed<ChartPoint[]>(() => (this.d()?.daily ?? []).map((x) => {
    const m = this.metric();
    const value = m === 'sales' ? toMinor(x.sales) / 100 : m === 'hours' ? Math.round(x.hours * 10) / 10 : x[m];
    return { label: x.day.slice(8), title: x.day + (x.onLeave ? ' · on leave' : ''), value };
  }));
  protected readonly format = computed(() => {
    const m = this.metric();
    if (m === 'sales') return (v: number) => money(v, this.fmt.currency(), this.fmt.locale());
    if (m === 'hours') return (v: number) => `${v}h`;
    return (v: number) => String(Math.round(v));
  });

  constructor() {
    void this.fmt.load();
    effect(() => {
      this.branches.currentId();
      untracked(() => void this.load());
    });
    const off = inject(RealtimeService).on(['staff.message', 'table.assigned', 'order.created', 'payment.recorded', 'staff.shift'], () => void this.load());
    inject(DestroyRef).onDestroy(off);
  }

  async load() {
    const b = this.branches.currentId();
    if (!b) return;
    try {
      const d = await firstValueFrom(this.http.get<Dash>(`${this.api}/api/v1/me/dashboard`, { params: new HttpParams().set('branchId', b) }));
      // First load: open the chart on something that has numbers.
      if (!this.d() && d.month.hours < 0.5) this.metric.set(d.month.orders ? 'orders' : d.month.tables ? 'tables' : 'hours');
      this.d.set(d);
    } catch (err) {
      this.toast.error(opsError(err));
    }
  }

  protected async read(ids: string[]) {
    if (!ids.length) return;
    try {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/me/messages/read`, { ids }));
      this.d.update((d) => (d ? { ...d, messages: d.messages.map((m) => (ids.includes(m.id) ? { ...m, read: true } : m)) } : d));
    } catch (err) {
      this.toast.error(opsError(err));
    }
  }

  protected pct(v: string) {
    return v.includes('.') ? v.replace(/\.?0+$/, '') : v;
  }

  protected secs(s: number) {
    return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
  }

  protected ago(iso: string) {
    return relativeTime(iso).toLowerCase();
  }
}
