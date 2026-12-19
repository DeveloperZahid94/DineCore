import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { DatePipe } from '@angular/common';
import { firstValueFrom } from 'rxjs';
import { API_URL, AuthStore, BranchStore, RealtimeService, errorMessage } from '@dinecore/web-core';
import { BarListComponent, ColumnChartComponent, type BarRow, type ChartPoint } from './shared/charts';
import { AuroraComponent, CountUpDirective, IconComponent, RevealDirective, SpotlightDirective, type IconName } from '@dinecore/ui';
import { AreaSparkComponent, RingComponent } from './viz.components';
import { TenantInfoService } from './shared/tenant-info.service';
import { money } from './shared/format';

interface Dashboard {
  date: string;
  salesToday: string;
  cashToday: string;
  ordersToday: number;
  cancelledToday: number;
  activeOrders: number;
  pendingKitchen: number;
  preparing: number;
  readyOrders: number;
  occupiedTables: number;
  totalTables: number;
  billRequests: number;
  openRequests: number;
  avgPrepMinutes: number | null;
  hourly: { hour: number; orders: number }[];
  bestSellers: { name: string; quantity: number; revenue: string }[];
}

const LIVE_TOPICS = ['order.created', 'order.updated', 'order.ready', 'order.served', 'order.cancelled', 'kitchen.ticket.updated',
  'payment.recorded', 'payment.reversed', 'bill.requested', 'service.request.created', 'service.request.updated',
  'table.session.opened', 'table.session.closed'];

@Component({
  selector: 'dc-dashboard-page',
  imports: [RouterLink, DatePipe, ColumnChartComponent, BarListComponent, AuroraComponent, CountUpDirective, IconComponent, RevealDirective, SpotlightDirective, AreaSparkComponent, RingComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './dashboard.page.html',
  styleUrl: './dashboard.page.scss',
})
export class DashboardPage {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  protected readonly auth = inject(AuthStore);
  protected readonly branches = inject(BranchStore);
  private readonly realtime = inject(RealtimeService);
  protected readonly tenantInfo = inject(TenantInfoService);

  protected readonly data = signal<Dashboard | null>(null);
  protected readonly error = signal('');
  protected readonly updatedAt = signal<Date | null>(null);
  private timer?: ReturnType<typeof setTimeout>;

  protected readonly tz = computed(() => this.branches.current()?.timezone ?? 'UTC');
  protected readonly greeting = computed(() => {
    this.updatedAt();
    const hour = Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hour12: false, timeZone: this.tz() }).format(new Date()));
    const first = (this.auth.user()?.fullName ?? '').split(' ')[0];
    const part = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
    return first ? `${part}, ${first}` : part;
  });
  protected readonly dateLabel = computed(() =>
    new Intl.DateTimeFormat('en', { weekday: 'long', day: 'numeric', month: 'long', timeZone: this.tz() }).format(new Date()),
  );

  /** Hourly order counts for the hero sparkline (from opening to now). */
  protected readonly sparkValues = computed(() => this.hourly().map((p) => p.value));

  /** Share of the day's active work, for the kitchen rings. */
  protected pct(n: number): number {
    const d = this.data();
    const total = d ? d.pendingKitchen + d.preparing + d.readyOrders : 0;
    return total ? Math.round((n / total) * 100) : 0;
  }

  protected readonly kpis = computed<{ label: string; value: number; hint: string; icon: IconName; tone: string; unit?: string; decimals?: number; attention?: boolean }[]>(() => {
    const d = this.data();
    if (!d) return [];
    return [
      { label: 'Orders today', value: d.ordersToday, hint: `${d.cancelledToday} cancelled`, icon: 'bag', tone: 'brand' },
      { label: 'Active orders', value: d.activeOrders, hint: `${d.readyOrders} ready to serve`, icon: 'zap', tone: 'violet' },
      { label: 'Avg. prep', value: d.avgPrepMinutes ?? 0, unit: 'min', decimals: 1, hint: 'Ticket to ready, today', icon: 'timer', tone: 'info' },
      { label: 'Bill requests', value: d.billRequests, hint: `${d.openRequests} open guest requests`, icon: 'receipt', tone: d.billRequests ? 'warning' : 'success', attention: d.billRequests > 0 },
    ];
  });

  protected readonly fmt = (v: string | number) => money(v, this.tenantInfo.currency(), this.tenantInfo.locale());

  protected readonly hourly = computed<ChartPoint[]>(() => {
    const d = this.data();
    if (!d) return [];
    const byHour = new Map(d.hourly.map((h) => [h.hour, h.orders]));
    const hours = d.hourly.map((h) => h.hour);
    const from = Math.min(10, ...hours);
    const to = Math.max(23, ...hours);
    const out: ChartPoint[] = [];
    for (let h = from; h <= to; h++) {
      const label = `${h % 12 || 12}${h < 12 ? 'a' : 'p'}`;
      const value = byHour.get(h) ?? 0;
      out.push({ label, value, title: `${String(h).padStart(2, '0')}:00 – ${String(h).padStart(2, '0')}:59`, detail: `${value} order${value === 1 ? '' : 's'}` });
    }
    return out;
  });

  protected readonly best = computed<BarRow[]>(() =>
    (this.data()?.bestSellers ?? []).map((b) => ({ label: b.name, value: b.quantity, display: `${b.quantity} sold`, detail: this.fmt(b.revenue) })),
  );

  protected readonly occupancy = computed(() => {
    const d = this.data();
    return d && d.totalTables ? Math.round((d.occupiedTables / d.totalTables) * 100) : 0;
  });

  constructor() {
    void this.tenantInfo.load().catch(() => undefined);
    effect(() => {
      if (this.branches.currentId()) {
        this.data.set(null);
        void this.load();
      }
    });
    let pending: ReturnType<typeof setTimeout> | undefined;
    const off = this.realtime.on(LIVE_TOPICS, () => {
      clearTimeout(pending);
      pending = setTimeout(() => void this.load(), 400); // coalesce bursts
    });
    // Hidden tabs skip the refresh and catch up as soon as they are shown again.
    const interval = setInterval(() => {
      if (!document.hidden) void this.load();
    }, 60_000);
    const onVisible = () => {
      if (!document.hidden) void this.load();
    };
    document.addEventListener('visibilitychange', onVisible);
    inject(DestroyRef).onDestroy(() => {
      off();
      clearInterval(interval);
      clearTimeout(pending);
      clearTimeout(this.timer);
      document.removeEventListener('visibilitychange', onVisible);
    });
  }

  protected async load() {
    const id = this.branches.currentId();
    if (!id) return;
    try {
      this.data.set(await firstValueFrom(this.http.get<Dashboard>(`${this.api}/api/v1/branches/${id}/dashboard`)));
      this.error.set('');
      this.updatedAt.set(new Date());
    } catch (err) {
      this.error.set(errorMessage(err));
    }
  }
}
