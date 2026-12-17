import { HttpClient, HttpParams } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { API_URL, BranchStore, errorMessage } from '@dinecore/web-core';
import { BarListComponent, ColumnChartComponent, type BarRow, type ChartPoint } from '../dashboard/shared/charts';
import { TenantInfoService } from '../dashboard/shared/tenant-info.service';
import { CountUpDirective, IconComponent, PagesComponent, RevealDirective, SpotlightDirective, paged } from '@dinecore/ui';
import { downloadCsv } from '../dashboard/shared/csv';
import { REVIEW_TAGS, REVIEW_TAG_LABEL, type ReviewTag } from '@dinecore/contracts';
import { minor, money, todayIn } from '../dashboard/shared/format';

interface SalesDay { day: string; bills: number; subtotal: string; serviceCharge: string; tax: string; total: string }
interface Sales { days: SalesDay[]; byBranch: { branchId: string; branchName: string; bills: number; total: string }[] }
interface OrdersSummary { total: number; completed: number; cancelled: number; inProgress: number; avgPrepMinutes: number | null; cancelReasons: { reason: string; count: number }[] }
interface BestSeller { menuItemId: string; name: string; quantity: number; revenue: string; orders: number }
interface TableTurn { tableId: string; label: string; area: string; branch: string; seats: number; turns: number; turnsPerDay: number; avgMinutes: number | null; occupiedHours: number; revenue: string }
interface TablesReport {
  days: number; tables: number; turns: number; avgDiningMinutes: number | null; medianDiningMinutes: number | null;
  turnsPerTablePerDay: number | null; revenuePerTurn: string | null; moves: Record<string, number> | null;
  byTable: TableTurn[]; byHour: { hour: number; turns: number; avgMinutes: number }[];
}
interface ReviewRow { id: string; rating: number; food: number | null; service: number | null; tags: ReviewTag[]; comment: string | null; table: string; branch: string; at: string }
interface ReviewsReport {
  count: number; average: string | null; food: string | null; service: string | null;
  stars: Record<string, number>; tags: { tag: ReviewTag; count: number }[]; latest: ReviewRow[];
}
interface PaymentDay { day: string; method: string; count: number; amount: string; reversedCount: number; reversedAmount: string }

type Preset = 'today' | '7d' | '30d' | 'month' | 'custom';

@Component({
  selector: 'dc-reports-page',
  imports: [FormsModule, ColumnChartComponent, BarListComponent, IconComponent, CountUpDirective, SpotlightDirective, RevealDirective, PagesComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './reports.page.html',
  styleUrl: './reports.page.scss',
})
export class ReportsPage {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  protected readonly branches = inject(BranchStore);
  protected readonly tenantInfo = inject(TenantInfoService);

  protected readonly tz = computed(() => this.branches.current()?.timezone ?? 'UTC');
  protected readonly preset = signal<Preset>('7d');
  protected from = todayIn(this.tz(), -6);
  protected to = todayIn(this.tz());
  protected branchId = '';

  protected readonly loading = signal(false);
  protected readonly error = signal('');
  protected readonly sales = signal<Sales | null>(null);
  protected readonly orders = signal<OrdersSummary | null>(null);
  protected readonly best = signal<BestSeller[]>([]);
  protected readonly payments = signal<PaymentDay[]>([]);
  protected readonly paymentsPage = paged(() => this.payments(), () => this.preset());
  protected readonly tables = signal<TablesReport | null>(null);
  protected readonly reviews = signal<ReviewsReport | null>(null);
  protected readonly tagLabel = REVIEW_TAG_LABEL;
  protected readonly reviewFilter = signal<'all' | 'low' | 'comments'>('all');
  protected readonly range = signal({ from: '', to: '' });

  protected readonly fmt = (v: string | number) => money(v, this.tenantInfo.currency(), this.tenantInfo.locale());

  /** One point per calendar day in range (missing days are zero, not gaps). */
  protected readonly salesPoints = computed<ChartPoint[]>(() => {
    const s = this.sales();
    const { from, to } = this.range();
    if (!s || !from) return [];
    const byDay = new Map(s.days.map((d) => [d.day, d]));
    const out: ChartPoint[] = [];
    for (let d = new Date(`${from}T00:00:00Z`); d <= new Date(`${to}T00:00:00Z`); d = new Date(d.getTime() + 86_400_000)) {
      const key = d.toISOString().slice(0, 10);
      const row = byDay.get(key);
      const label = new Intl.DateTimeFormat('en', { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(d);
      out.push({
        label, value: minor(row?.total ?? 0) / 100,
        title: new Intl.DateTimeFormat('en', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).format(d),
        detail: `${this.fmt(row?.total ?? 0)} · ${row?.bills ?? 0} bills`,
      });
    }
    return out;
  });
  protected readonly totals = computed(() => {
    const days = this.sales()?.days ?? [];
    const sum = (k: keyof SalesDay) => days.reduce((a, d) => a + minor(d[k] as string), 0);
    const bills = days.reduce((a, d) => a + d.bills, 0);
    const total = sum('total');
    return { total, subtotal: sum('subtotal'), tax: sum('tax'), service: sum('serviceCharge'), bills, avg: bills ? Math.round(total / bills) : 0 };
  });
  protected readonly bestRows = computed<BarRow[]>(() =>
    this.best().slice(0, 10).map((b) => ({ label: b.name, value: b.quantity, display: `${b.quantity}`, detail: `${this.fmt(b.revenue)} · ${b.orders} orders` })),
  );
  protected readonly branchRows = computed<BarRow[]>(() =>
    (this.sales()?.byBranch ?? []).map((b) => ({ label: b.branchName, value: minor(b.total), display: this.fmt(b.total), detail: `${b.bills} bills` })),
  );
  /** Guests seated per hour of the day: when tables turn over. */
  protected readonly hourPoints = computed<ChartPoint[]>(() => {
    const t = this.tables();
    if (!t?.byHour.length) return [];
    const by = new Map(t.byHour.map((h) => [h.hour, h]));
    const first = Math.min(...t.byHour.map((h) => h.hour));
    const last = Math.max(...t.byHour.map((h) => h.hour));
    const out: ChartPoint[] = [];
    for (let h = first; h <= last; h++) {
      const row = by.get(h);
      out.push({ label: `${String(h).padStart(2, '0')}:00`, value: row?.turns ?? 0, title: `${String(h).padStart(2, '0')}:00–${String(h + 1).padStart(2, '0')}:00`,
        detail: row ? `${row.turns} tables seated · avg. ${row.avgMinutes} min` : 'No tables seated' });
    }
    return out;
  });
  protected readonly tableRows = computed<BarRow[]>(() =>
    (this.tables()?.byTable ?? []).slice(0, 12).map((t) => ({
      label: `Table ${t.label}`, value: t.turns, display: `${t.turns}`,
      detail: `${t.area}${t.avgMinutes != null ? ' · avg. ' + t.avgMinutes + ' min' : ''} · ${this.fmt(t.revenue)}`,
    })),
  );
  protected readonly moveCount = computed(() => {
    const m = this.tables()?.moves ?? {};
    return { transfer: m['transfer'] ?? 0, merge: m['merge'] ?? 0, order: m['order_move'] ?? 0 };
  });
  protected readonly cancelRate = computed(() => {
    const o = this.orders();
    return o && o.total ? Math.round((o.cancelled / o.total) * 1000) / 10 : 0;
  });

  constructor() {
    void this.tenantInfo.load().catch(() => undefined);
    void this.run();
  }

  protected applyPreset(p: Preset) {
    this.preset.set(p);
    const tz = this.tz();
    this.to = todayIn(tz);
    if (p === 'today') this.from = this.to;
    if (p === '7d') this.from = todayIn(tz, -6);
    if (p === '30d') this.from = todayIn(tz, -29);
    if (p === 'month') this.from = `${this.to.slice(0, 8)}01`;
    void this.run();
  }

  protected async run() {
    if (!this.from || !this.to || this.from > this.to) {
      this.error.set('Choose a start date on or before the end date.');
      return;
    }
    this.loading.set(true);
    this.error.set('');
    let params = new HttpParams().set('from', this.from).set('to', this.to);
    if (this.branchId) params = params.set('branchId', this.branchId);
    const get = <T>(path: string) => firstValueFrom(this.http.get<T>(`${this.api}/api/v1/reports/${path}`, { params }));
    try {
      const [s, o, b, p, t, rv] = await Promise.all([
        get<Sales>('sales'), get<OrdersSummary>('orders'), get<BestSeller[]>('best-sellers'), get<PaymentDay[]>('payments'), get<TablesReport>('tables'),
        get<ReviewsReport>('reviews'),
      ]);
      this.sales.set(s);
      this.orders.set(o);
      this.best.set(b);
      this.payments.set(p);
      this.tables.set(t);
      this.reviews.set(rv);
      this.range.set({ from: this.from, to: this.to });
    } catch (err) {
      this.error.set(errorMessage(err));
    } finally {
      this.loading.set(false);
    }
  }

  private file(name: string) {
    return `dinecore-${name}-${this.range().from}_to_${this.range().to}.csv`;
  }
  protected exportSales() {
    downloadCsv(this.file('sales'), ['Day', 'Bills', 'Subtotal', 'Service charge', 'Tax', 'Total'],
      (this.sales()?.days ?? []).map((d) => [d.day, d.bills, d.subtotal, d.serviceCharge, d.tax, d.total]));
  }
  protected exportBest() {
    downloadCsv(this.file('best-sellers'), ['Dish', 'Quantity', 'Orders', 'Revenue'], this.best().map((b) => [b.name, b.quantity, b.orders, b.revenue]));
  }
  protected exportPayments() {
    downloadCsv(this.file('payments'), ['Day', 'Method', 'Payments', 'Amount', 'Reversed', 'Reversed amount'],
      this.payments().map((p) => [p.day, p.method, p.count, p.amount, p.reversedCount, p.reversedAmount]));
  }
  protected exportBranches() {
    downloadCsv(this.file('branches'), ['Branch', 'Bills', 'Total'], (this.sales()?.byBranch ?? []).map((b) => [b.branchName, b.bills, b.total]));
  }
  protected exportTables() {
    downloadCsv(this.file('tables'), ['Branch', 'Area', 'Table', 'Seats', 'Turns', 'Turns per day', 'Avg. minutes', 'Occupied hours', 'Revenue'],
      (this.tables()?.byTable ?? []).map((t) => [t.branch, t.area, t.label, t.seats, t.turns, t.turnsPerDay, t.avgMinutes ?? '', t.occupiedHours, t.revenue]));
  }
  /** Star distribution, 5 down to 1, as a share of all reviews. */
  protected readonly starRows = computed(() => {
    const r = this.reviews();
    if (!r) return [];
    return [5, 4, 3, 2, 1].map((n) => {
      const c = r.stars[String(n)] ?? 0;
      return { n, count: c, pct: r.count ? Math.round((c / r.count) * 100) : 0 };
    });
  });
  protected readonly shownReviews = computed(() => {
    const list = this.reviews()?.latest ?? [];
    const f = this.reviewFilter();
    return f === 'low' ? list.filter((x) => x.rating <= 2) : f === 'comments' ? list.filter((x) => !!x.comment) : list;
  });
  protected readonly reviewsPage = paged(() => this.shownReviews(), () => this.reviewFilter());
  protected isGood(tag: ReviewTag) {
    return (REVIEW_TAGS.good as readonly string[]).includes(tag);
  }
  protected when(iso: string) {
    return new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
  }
  protected exportReviews() {
    downloadCsv(this.file('reviews'), ['When', 'Branch', 'Table', 'Rating', 'Food', 'Service', 'Tags', 'Comment'],
      (this.reviews()?.latest ?? []).map((r) => [r.at, r.branch, r.table, r.rating, r.food ?? '', r.service ?? '',
        r.tags.map((t) => REVIEW_TAG_LABEL[t] ?? t).join('; '), r.comment ?? '']));
  }

  protected exportCancels() {
    downloadCsv(this.file('cancellations'), ['Reason', 'Orders'], (this.orders()?.cancelReasons ?? []).map((c) => [c.reason, c.count]));
  }

  protected m(v: number) {
    return this.fmt((v / 100).toFixed(2));
  }
}
