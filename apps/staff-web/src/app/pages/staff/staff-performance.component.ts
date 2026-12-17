import { HttpClient, HttpParams } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { toMinor } from '@dinecore/domain';
import { IconComponent, MoneyPipe, PagesComponent, paged } from '@dinecore/ui';
import { API_URL, BranchStore, ToastService } from '@dinecore/web-core';
import { TenantFormat, opsError } from '../orders/ops-shared';
import { todayIn } from '../dashboard/shared/format';
import { downloadCsv } from '../dashboard/shared/csv';

interface Person {
  userId: string; name: string; roleName: string; hours: number; tables: number; guests: number; orders: number;
  sales: string; salesPerHour: string | null; calls: number; answered: number; avgResponse: number | null;
  onTime: number; missed: number; rating: number | null; reviews: number;
}
interface StaffReport {
  from: string; to: string;
  totals: { calls: number; answered: number; avgResponse: number | null; onTime: number; unassignedTables: number; hours: number };
  people: Person[];
}
type Preset = 'today' | '7d' | '30d' | 'month';

/** How each person did: tables, sales, how fast they answer calls, guest ratings. */
@Component({
  selector: 'dc-staff-performance',
  imports: [IconComponent, MoneyPipe, PagesComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="bar">
      <div class="presets" role="group" aria-label="Dates">
        @for (p of [['today', 'Today'], ['7d', '7 days'], ['30d', '30 days'], ['month', 'This month']]; track p[0]) {
          <button type="button" [class.on]="preset() === p[0]" [attr.aria-pressed]="preset() === p[0]" (click)="preset.set($any(p[0]))">{{ p[1] }}</button>
        }
      </div>
      <button type="button" class="dc-btn csv" (click)="exportCsv()" [disabled]="!report()?.people?.length"><dc-icon name="download" [size]="15" />CSV</button>
    </div>

    @if (report(); as r) {
      <div class="kpis" [class.dim]="loading()">
        <div class="kpi"><span>Guest calls</span><strong>{{ r.totals.calls }}</strong><small>{{ r.totals.answered }} answered</small></div>
        <div class="kpi" [class.ok]="r.totals.avgResponse !== null && r.totals.avgResponse <= 90"><span>Avg. response</span>
          <strong>{{ secs(r.totals.avgResponse) }}</strong><small>{{ pct(r.totals.onTime, r.totals.answered) }} on time</small></div>
        <div class="kpi"><span>Hours worked</span><strong>{{ r.totals.hours }}</strong><small>across the team</small></div>
        <div class="kpi" [class.warn]="r.totals.unassignedTables > 0"><span>Tables with no waiter</span><strong>{{ r.totals.unassignedTables }}</strong>
          <small>{{ r.totals.unassignedTables ? 'nobody on shift had room' : 'every table had a waiter' }}</small></div>
      </div>

      @if (stars(); as s) {
        <div class="stars">
          @if (s.sales) { <div class="star"><span class="ic" aria-hidden="true">💰</span><div><small>Top sales</small><strong>{{ s.sales.name }}</strong>
            <span>{{ minor(s.sales.sales) | money: fmt.currency() : fmt.locale() }}</span></div></div> }
          @if (s.fast) { <div class="star"><span class="ic" aria-hidden="true">⚡</span><div><small>Fastest to answer</small><strong>{{ s.fast.name }}</strong>
            <span>{{ secs(s.fast.avgResponse) }} average</span></div></div> }
          @if (s.rated) { <div class="star"><span class="ic" aria-hidden="true">⭐</span><div><small>Best rated</small><strong>{{ s.rated.name }}</strong>
            <span>{{ s.rated.rating }} from {{ s.rated.reviews }} review{{ s.rated.reviews === 1 ? '' : 's' }}</span></div></div> }
        </div>
      }

      <div class="dc-card dc-card--flush">
        @if (!r.people.length) {
          <p class="dc-faint none">No activity in this period yet. Numbers appear once staff start shifts and serve tables.</p>
        } @else {
          <div class="dc-table-wrap">
            <table class="dc-table perf">
              <thead><tr>
                <th scope="col">Person</th><th scope="col" class="num">Hours</th><th scope="col" class="num">Tables</th>
                <th scope="col" class="num">Orders</th><th scope="col" class="num">Sales</th><th scope="col" class="num">Per hour</th>
                <th scope="col" class="num">Calls answered</th><th scope="col" class="num">Avg. response</th><th scope="col" class="num">Missed</th>
                <th scope="col" class="num">Rating</th>
              </tr></thead>
              <tbody>
                @for (p of people.items(); track p.userId) {
                  <tr>
                    <td><strong>{{ p.name }}</strong><small class="dc-faint role">{{ p.roleName }}</small></td>
                    <td class="num">{{ p.hours }}</td>
                    <td class="num">{{ p.tables }}@if (p.guests) { <small class="dc-faint role">{{ p.guests }} phone{{ p.guests === 1 ? '' : 's' }}</small> }</td>
                    <td class="num">{{ p.orders }}</td>
                    <td class="num strong">{{ minor(p.sales) | money: fmt.currency() : fmt.locale() }}</td>
                    <td class="num">{{ p.salesPerHour ? (minor(p.salesPerHour) | money: fmt.currency() : fmt.locale()) : '—' }}</td>
                    <td class="num">{{ p.answered }}@if (p.calls) { <small class="dc-faint"> / {{ p.calls }} sent</small> }</td>
                    <td class="num" [class.good]="p.avgResponse !== null && p.avgResponse <= 60" [class.slow]="p.avgResponse !== null && p.avgResponse > 120">{{ secs(p.avgResponse) }}</td>
                    <td class="num" [class.slow]="p.missed > 0">{{ p.missed }}</td>
                    <td class="num">{{ p.rating !== null ? '★ ' + p.rating : '—' }}</td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
          <dc-pages [of]="people" label="Staff pages" />
          <p class="dc-faint foot">Tables, orders, sales and ratings count tables the person was serving. A call is “missed” when it was sent to them and someone else answered, or nobody answered in time.</p>
        }
      </div>
    } @else {
      <div class="dc-skeleton" style="height: 280px"></div>
    }
  `,
  styles: `
    :host { display: flex; flex-direction: column; gap: var(--dc-space-4); }
    .bar { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; .csv { margin-left: auto; min-height: 44px; } }
    .presets { display: flex; gap: 4px; padding: 4px; border-radius: 999px; border: 1px solid var(--dc-border); background: var(--dc-surface);
      button { min-height: 40px; padding: 0 14px; border: 0; border-radius: 999px; background: none; color: var(--dc-text-muted); font-weight: 800;
        font-size: var(--dc-text-sm); cursor: pointer; &.on { background: var(--dc-text); color: var(--dc-bg); } } }
    .kpis { display: grid; gap: 10px; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); transition: opacity var(--dc-dur); }
    .dim { opacity: 0.6; }
    .kpi { --c: var(--dc-text); display: flex; flex-direction: column; gap: 2px; padding: 12px 16px; border-radius: var(--dc-radius-md);
      border: 1px solid var(--dc-border); background: var(--dc-glass);
      span { font-size: 0.68rem; font-weight: 800; letter-spacing: 0.1em; text-transform: uppercase; color: var(--dc-text-faint); }
      strong { font: 600 var(--dc-text-xl) / 1.2 var(--dc-font-display); color: var(--c); font-variant-numeric: tabular-nums; }
      small { font-size: var(--dc-text-xs); color: var(--dc-text-muted); }
      &.ok { --c: var(--dc-success); } &.warn { --c: var(--dc-warning); } }
    .stars { display: grid; gap: 10px; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); }
    .star { display: flex; align-items: center; gap: 12px; padding: 12px 16px; border-radius: var(--dc-radius-md);
      border: 1px solid color-mix(in oklab, var(--dc-brand) 30%, var(--dc-border));
      background: linear-gradient(120deg, color-mix(in oklab, var(--dc-brand) 10%, var(--dc-surface)), var(--dc-surface));
      .ic { font-size: 1.6rem; } div { display: flex; flex-direction: column; }
      small { font-size: var(--dc-text-xs); color: var(--dc-text-faint); font-weight: 800; text-transform: uppercase; letter-spacing: 0.06em; }
      span { font-size: var(--dc-text-xs); color: var(--dc-text-muted); } }
    .perf { td small.role { display: block; } .strong { font-weight: 800; } .good { color: var(--dc-success); font-weight: 800; }
      .slow { color: var(--dc-warning); font-weight: 800; } }
    .none, .foot { padding: var(--dc-space-4) var(--dc-space-5); font-size: var(--dc-text-xs); }
    @media (prefers-reduced-motion: reduce) { .kpis { transition: none; } }
  `,
})
export class StaffPerformanceComponent {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly toast = inject(ToastService);
  private readonly branches = inject(BranchStore);
  protected readonly fmt = inject(TenantFormat);
  protected readonly minor = toMinor;

  protected readonly preset = signal<Preset>('7d');
  protected readonly report = signal<StaffReport | null>(null);
  protected readonly people = paged(() => this.report()?.people, () => this.preset());
  protected readonly loading = signal(false);

  /** Who stands out (only when there is someone to compare). */
  protected readonly stars = computed(() => {
    const p = (this.report()?.people ?? []).filter((x) => x.tables || x.answered);
    if (p.length < 1) return null;
    const by = <T>(f: (x: Person) => T | null, better: (a: T, b: T) => boolean) =>
      p.reduce<Person | null>((best, x) => { const v = f(x); return v === null ? best : !best || better(v, f(best) as T) ? x : best; }, null);
    return {
      sales: by((x) => (toMinor(x.sales) > 0 ? toMinor(x.sales) : null), (a, b) => a > b),
      fast: by((x) => (x.answered >= 1 ? x.avgResponse : null), (a, b) => a < b),
      rated: by((x) => (x.reviews >= 1 ? x.rating : null), (a, b) => a > b),
    };
  });

  constructor() {
    void this.fmt.load();
    effect(() => {
      this.branches.currentId();
      this.preset();
      untracked(() => void this.load());
    });
  }

  private range(): [string, string] {
    const tz = this.branches.current()?.timezone ?? 'UTC';
    const today = todayIn(tz);
    const p = this.preset();
    if (p === '7d') return [todayIn(tz, -6), today];
    if (p === '30d') return [todayIn(tz, -29), today];
    if (p === 'month') return [`${today.slice(0, 8)}01`, today];
    return [today, today];
  }

  async load() {
    const b = this.branches.currentId();
    if (!b) return;
    const [from, to] = this.range();
    this.loading.set(true);
    try {
      this.report.set(await firstValueFrom(this.http.get<StaffReport>(`${this.api}/api/v1/reports/staff`,
        { params: new HttpParams().set('branchId', b).set('from', from).set('to', to) })));
    } catch (err) {
      this.toast.error(opsError(err));
    } finally {
      this.loading.set(false);
    }
  }

  protected secs(s: number | null) {
    if (s === null || s === undefined) return '—';
    return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
  }

  protected pct(n: number, of: number) {
    return of ? `${Math.round((n / of) * 100)}%` : '—';
  }

  protected exportCsv() {
    const r = this.report();
    if (!r) return;
    downloadCsv(`dinecore-staff-performance-${r.from}_to_${r.to}.csv`,
      ['Person', 'Role', 'Hours', 'Tables', 'Guests', 'Orders', 'Sales', 'Sales per hour', 'Calls sent', 'Calls answered', 'Avg response (s)', 'On time', 'Missed', 'Rating', 'Reviews'],
      r.people.map((p) => [p.name, p.roleName, p.hours, p.tables, p.guests, p.orders, p.sales, p.salesPerHour ?? '', p.calls, p.answered,
        p.avgResponse ?? '', p.onTime, p.missed, p.rating ?? '', p.reviews]));
  }
}
