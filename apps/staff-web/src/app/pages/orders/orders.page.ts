import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { toMinor } from '@dinecore/domain';
import { IconComponent, MoneyPipe, PagerComponent, SheetComponent, PAGE_SIZE } from '@dinecore/ui';
import { API_URL, AuthStore, BranchStore, RealtimeService, ToastService } from '@dinecore/web-core';
import { ORDER_STATUS, TICKET_STATUS, TenantFormat, debounce, opsError, timeIn, waitLabel, type OrderDoc, readyItems } from './ops-shared';

type Scope = 'active' | 'today' | 'all';

type StatusGroup = 'waiting' | 'kitchen' | 'ready' | 'served' | 'cancelled';

@Component({
  selector: 'dc-orders-page',
  imports: [FormsModule, MoneyPipe, SheetComponent, IconComponent, PagerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './orders.page.html',
  styleUrl: './orders.page.scss',
})
export class OrdersPage {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly branches = inject(BranchStore);
  private readonly realtime = inject(RealtimeService);
  private readonly toast = inject(ToastService);
  protected readonly auth = inject(AuthStore);
  protected readonly fmt = inject(TenantFormat);

  protected readonly minor = toMinor;
  protected readonly orderStatus = ORDER_STATUS;
  protected readonly ticketStatus = TICKET_STATUS;

  protected readonly scope = signal<Scope>('active');
  /** Waiters: only orders on their own tables ("My orders"). */
  protected readonly mine = computed(() =>
    this.auth.can('service.operate') && !this.auth.can('service.assign') && !this.auth.can('bill.manage'));
  protected readonly status = signal<StatusGroup | null>(null);
  protected readonly counts = signal<Record<StatusGroup | 'all', number> | null>(null);
  protected readonly groups: { id: StatusGroup; label: string; dot: string }[] = [
    { id: 'waiting', label: 'Waiting', dot: 'warning' }, { id: 'kitchen', label: 'In kitchen', dot: 'info' },
    { id: 'ready', label: 'Ready', dot: 'success' }, { id: 'served', label: 'Served', dot: 'muted' },
    { id: 'cancelled', label: 'Cancelled', dot: 'danger' },
  ];
  /** Status chips that make sense for the chosen range ("Active" has nothing served). */
  protected readonly shownGroups = computed(() =>
    this.scope() === 'active' ? this.groups.filter((g) => ['waiting', 'kitchen', 'ready'].includes(g.id)) : this.groups);
  protected readonly search = signal('');
  protected readonly orders = signal<OrderDoc[]>([]);
  protected readonly loading = signal(true);
  protected readonly error = signal('');
  protected readonly now = signal(Date.now());

  protected readonly detail = signal<OrderDoc | null>(null);
  protected readonly detailOpen = signal(false);
  protected readonly busy = signal(false);
  protected readonly cancelling = signal(false);
  protected readonly reason = signal('');

  /** The server searches every order ("#12" = order 12; "5" = table 5 or order 5) and returns one page. */
  protected readonly filtered = computed(() => this.orders());
  protected readonly total = signal(0);
  protected readonly page = signal(1);
  protected readonly pageSize = signal(PAGE_SIZE);

  private seq = 0;

  constructor() {
    void this.fmt.load();
    const destroyRef = inject(DestroyRef);
    const reload = debounce(() => {
      void this.load();
      const d = this.detail();
      if (d && this.detailOpen()) void this.open(d.id, true);
    }, 250);
    const off = this.realtime.on(['order.created', 'order.updated', 'order.ready', 'order.served', 'order.cancelled', 'kitchen.ticket.updated'], reload);
    const tick = setInterval(() => this.now.set(Date.now()), 30_000);
    destroyRef.onDestroy(() => {
      off();
      clearInterval(tick);
    });
    effect(() => {
      this.branches.currentId();
      this.scope();
      this.status();
      untracked(() => {
        this.loading.set(true);
        this.page.set(1);
        void this.load();
      });
    });
    const searchLater = debounce(() => {
      this.page.set(1);
      void this.load();
    }, 300);
    let firstSearch = true;
    effect(() => {
      this.search();
      if (firstSearch) {
        firstSearch = false;
        return;
      }
      untracked(searchLater);
    });
  }

  async load() {
    const b = this.branches.currentId();
    if (!b) return;
    const seq = ++this.seq;
    try {
      const params: Record<string, string> = {
        scope: this.scope(), limit: String(this.pageSize()), offset: String((this.page() - 1) * this.pageSize()),
      };
      if (this.search().trim()) params['q'] = this.search().trim();
      const st = this.status();
      if (st && this.shownGroups().some((g) => g.id === st)) params['status'] = st;
      const res = await firstValueFrom(
        this.http.get<{ items: OrderDoc[]; total: number; counts: Record<StatusGroup | 'all', number> }>(
          `${this.api}/api/v1/branches/${b}/orders/page`, { params }),
      );
      if (seq !== this.seq) return;
      this.orders.set(res.items);
      this.total.set(res.total);
      this.counts.set(res.counts);
      // A page emptied by new activity (e.g. orders finished) falls back to the last page.
      if (!res.items.length && res.total > 0 && this.page() > 1) {
        this.page.set(Math.ceil(res.total / this.pageSize()));
        void this.load();
      }
      this.error.set('');
    } catch (err) {
      if (seq === this.seq) this.error.set(opsError(err));
    } finally {
      if (seq === this.seq) this.loading.set(false);
    }
  }

  protected goPage(p: number) {
    this.page.set(p);
    this.loading.set(true);
    void this.load();
  }

  protected setPageSize(n: number) {
    this.pageSize.set(n);
    this.page.set(1);
    void this.load();
  }

  protected time(iso: string | null) {
    return timeIn(iso, this.branches.current()?.timezone, this.fmt.locale());
  }

  protected wait(iso: string | null) {
    return waitLabel(iso, this.now());
  }

  /** "2 of 3 dishes ready" / "All served" — how far along the order is. */
  protected progress(o: OrderDoc): string {
    const items = o.items.filter((i) => i.status !== 'cancelled');
    if (o.status === 'cancelled') return o.cancelReason ? `Cancelled: ${o.cancelReason}` : 'Cancelled';
    if (o.status === 'awaiting_confirmation') return 'Needs your OK before the kitchen starts';
    const served = items.filter((i) => i.status === 'served').length;
    const ready = items.filter((i) => i.status === 'ready').length;
    const cooking = items.filter((i) => i.status === 'preparing').length;
    if (items.length && served === items.length) return 'All served';
    if (ready) return `${ready} of ${items.length} dish${items.length === 1 ? '' : 'es'} ready to serve${served ? ` · ${served} served` : ''}`;
    if (cooking) return `${cooking} of ${items.length} cooking${served ? ` · ${served} served` : ''}`;
    return served ? `${served} of ${items.length} served` : 'In the kitchen queue';
  }

  protected itemCount(o: OrderDoc) {
    return o.items.filter((i) => i.status !== 'cancelled').reduce((n, i) => n + i.quantity, 0);
  }

  protected optionNames(i: OrderDoc['items'][number]) {
    return i.options.map((x) => x.name).join(', ');
  }

  protected eventLabel(to: string) {
    return ORDER_STATUS[to as keyof typeof ORDER_STATUS]?.label ?? TICKET_STATUS[to]?.label ?? to;
  }

  protected ticketLabel(status: string) {
    return TICKET_STATUS[status]?.label ?? status;
  }

  protected ticketBadge(status: string) {
    return TICKET_STATUS[status]?.badge ?? '';
  }

  protected canServe(o: OrderDoc) {
    return this.auth.can('service.operate') && readyItems(o).length > 0;
  }

  protected readyCount(o: OrderDoc) {
    return readyItems(o).length;
  }

  protected readonly itemStatusLabel: Record<string, string> = {
    pending: 'Waiting', preparing: 'Cooking', ready: 'Ready at the pass', served: 'Served', cancelled: 'Cancelled',
  };

  protected canCancel(o: OrderDoc) {
    return this.auth.can('order.cancel') && !['served', 'completed', 'cancelled'].includes(o.status);
  }

  async open(id: string, silent = false) {
    if (!silent) {
      this.detailOpen.set(true);
      this.cancelling.set(false);
      this.reason.set('');
      const cached = this.orders().find((o) => o.id === id);
      this.detail.set(cached ?? null);
    }
    try {
      this.detail.set(await firstValueFrom(this.http.get<OrderDoc>(`${this.api}/api/v1/orders/${id}`)));
    } catch (err) {
      if (!silent) this.toast.error(opsError(err));
    }
  }

  protected close() {
    this.detailOpen.set(false);
  }

  private async act(path: string, body: unknown, success: string) {
    const d = this.detail();
    if (!d || this.busy()) return;
    this.busy.set(true);
    try {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/orders/${d.id}/${path}`, body));
      this.toast.success(success);
      await Promise.all([this.open(d.id, true), this.load()]);
      this.cancelling.set(false);
    } catch (err) {
      this.toast.error(opsError(err));
    } finally {
      this.busy.set(false);
    }
  }

  protected confirm() {
    return this.act('confirm', null, 'Order confirmed and sent to the kitchen');
  }

  protected serve() {
    return this.act('serve', null, 'Marked as served');
  }

  protected cancel() {
    if (this.reason().trim().length < 3) return;
    return this.act('cancel', { reason: this.reason().trim() }, 'Order cancelled');
  }
}
