import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { toMinor } from '@dinecore/domain';
import { IconComponent, MoneyPipe, RevealDirective, SheetComponent, SpotlightDirective, type IconName } from '@dinecore/ui';
import { API_URL, AuthStore, BranchStore, RealtimeService, ToastService, newIdempotencyKey } from '@dinecore/web-core';
import { ORDER_STATUS, TenantFormat, debounce, opsError, timeIn, waitLabel, type OrderDoc } from '../orders/ops-shared';
import { MenuPickerComponent, type AdminMenu, type PickedLine } from './menu-picker.component';

interface FloorSession {
  id: string; status: 'open' | 'bill_requested'; confirmed: boolean; openedAt: string; guests: number;
  activeOrders: number; readyOrders: number; awaitingConfirmation: number; openRequests: string[];
  subtotal: string; billStatus: string | null;
}
interface FloorTable { id: string; areaId: string; label: string; seats: number; isActive: boolean; session: FloorSession | null }
interface Floor { areas: { id: string; name: string }[]; tables: FloorTable[] }
interface ServiceRequest {
  id: string; kind: 'waiter' | 'bill' | 'water' | 'cutlery'; note: string | null; status: 'open' | 'acknowledged';
  tableLabel: string; tableId: string; sessionId: string; createdAt: string; acknowledgedAt: string | null; acknowledgedBy: string | null;
}
type TableState = 'free' | 'occupied' | 'confirm' | 'ready' | 'bill';
type Tab = 'tables' | 'ready' | 'requests';

const STATE_LABEL: Record<TableState, string> = {
  free: 'Free', occupied: 'Seated', confirm: 'Confirm order', ready: 'Food ready', bill: 'Bill requested',
};
const REQUEST_LABEL: Record<ServiceRequest['kind'], { label: string; icon: IconName }> = {
  waiter: { label: 'Needs a waiter', icon: 'hand' },
  bill: { label: 'Asked for the bill', icon: 'receipt' },
  water: { label: 'Wants water', icon: 'water' },
  cutlery: { label: 'Needs cutlery', icon: 'cutlery' },
};

@Component({
  selector: 'dc-waiter-page',
  imports: [FormsModule, MoneyPipe, SheetComponent, MenuPickerComponent, IconComponent, SpotlightDirective, RevealDirective],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './waiter.page.html',
  styleUrl: './waiter.page.scss',
})
export class WaiterPage {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  protected readonly branches = inject(BranchStore);
  private readonly realtime = inject(RealtimeService);
  private readonly toast = inject(ToastService);
  protected readonly auth = inject(AuthStore);
  protected readonly fmt = inject(TenantFormat);

  protected readonly minor = toMinor;
  protected readonly orderStatus = ORDER_STATUS;
  protected readonly stateLabel = STATE_LABEL;
  protected readonly requestLabel = REQUEST_LABEL;

  protected readonly tab = signal<Tab>('tables');
  protected readonly floor = signal<Floor | null>(null);
  protected readonly orders = signal<OrderDoc[]>([]);
  protected readonly requests = signal<ServiceRequest[]>([]);
  protected readonly loading = signal(true);
  protected readonly error = signal('');
  protected readonly now = signal(Date.now());
  protected readonly busy = signal<ReadonlySet<string>>(new Set());

  // Table sheet
  protected readonly selectedId = signal<string | null>(null);
  protected readonly picking = signal(false);
  protected readonly menu = signal<AdminMenu | null>(null);
  protected readonly cart = signal<PickedLine[]>([]);
  protected readonly orderNote = signal('');
  private orderKey: string | null = null;

  protected readonly selected = computed(() => this.floor()?.tables.find((t) => t.id === this.selectedId()) ?? null);
  protected readonly selectedOrders = computed(() => {
    const s = this.selected()?.session;
    return s ? this.orders().filter((o) => o.sessionId === s.id) : [];
  });
  protected readonly areas = computed(() => {
    const f = this.floor();
    if (!f) return [];
    return f.areas
      .map((a) => ({ ...a, tables: f.tables.filter((t) => t.areaId === a.id) }))
      .filter((a) => a.tables.length);
  });
  protected readonly readyOrders = computed(() => this.orders().filter((o) => o.status === 'ready'));
  protected readonly heldOrders = computed(() => this.orders().filter((o) => o.status === 'awaiting_confirmation'));
  protected readonly counts = computed(() => {
    const tables = this.floor()?.tables ?? [];
    return {
      occupied: tables.filter((t) => t.session).length,
      free: tables.filter((t) => !t.session && t.isActive).length,
      ready: this.readyOrders().length,
      requests: this.requests().length,
    };
  });
  protected readonly cartTotal = computed(() => this.cart().reduce((s, l) => s + l.unitMinor * l.quantity, 0));
  protected readonly cartCount = computed(() => this.cart().reduce((s, l) => s + l.quantity, 0));

  private seenReady = new Set<string>();
  private seenRequests = new Set<string>();
  private firstLoad = true;
  private seq = 0;

  constructor() {
    void this.fmt.load();
    const destroyRef = inject(DestroyRef);
    const reload = debounce(() => void this.load(), 200);
    const off = this.realtime.on(['*'], reload);
    const tick = setInterval(() => this.now.set(Date.now()), 30_000);
    const poll = setInterval(() => void this.load(), 45_000);
    destroyRef.onDestroy(() => {
      off();
      clearInterval(tick);
      clearInterval(poll);
    });
    effect(() => {
      this.branches.currentId();
      untracked(() => {
        this.firstLoad = true;
        this.loading.set(true);
        this.selectedId.set(null);
        void this.load();
      });
    });
  }

  // ---------------------------------------------------------------- data
  async load() {
    const b = this.branches.currentId();
    if (!b) return;
    const seq = ++this.seq;
    try {
      const [floor, orders, requests] = await Promise.all([
        firstValueFrom(this.http.get<Floor>(`${this.api}/api/v1/branches/${b}/floor`)),
        firstValueFrom(this.http.get<{ items: OrderDoc[] }>(`${this.api}/api/v1/branches/${b}/orders`, { params: { scope: 'active' } })),
        firstValueFrom(this.http.get<{ items: ServiceRequest[] }>(`${this.api}/api/v1/branches/${b}/requests`)),
      ]);
      if (seq !== this.seq) return;
      const newReady = orders.items.filter((o) => o.status === 'ready' && !this.seenReady.has(o.id));
      const newReq = requests.items.filter((r) => !this.seenRequests.has(r.id));
      orders.items.filter((o) => o.status === 'ready').forEach((o) => this.seenReady.add(o.id));
      requests.items.forEach((r) => this.seenRequests.add(r.id));
      if (!this.firstLoad && (newReady.length || newReq.length)) {
        navigator.vibrate?.([120, 60, 120]);
        const msg = newReady.length
          ? `Order #${newReady[0].orderNumber} for table ${newReady[0].tableLabel} is ready`
          : `Table ${newReq[0].tableLabel}: ${REQUEST_LABEL[newReq[0].kind].label.toLowerCase()}`;
        this.toast.show(msg, 'info');
      }
      this.firstLoad = false;
      this.floor.set(floor);
      this.orders.set(orders.items);
      this.requests.set(requests.items);
      this.error.set('');
    } catch (err) {
      if (seq === this.seq) this.error.set(opsError(err));
    } finally {
      if (seq === this.seq) this.loading.set(false);
    }
  }

  // ---------------------------------------------------------------- view helpers
  protected state(t: FloorTable): TableState {
    const s = t.session;
    if (!s) return 'free';
    if (s.awaitingConfirmation > 0) return 'confirm';
    if (s.status === 'bill_requested' || s.openRequests.includes('bill')) return 'bill';
    if (s.readyOrders > 0) return 'ready';
    return 'occupied';
  }

  protected wait(iso: string | null) {
    return waitLabel(iso, this.now());
  }

  protected time(iso: string | null) {
    return timeIn(iso, this.branches.current()?.timezone, this.fmt.locale());
  }

  protected stateText(s: string) {
    return STATE_LABEL[s as TableState] ?? s;
  }

  protected requestText(kind: string): string {
    return REQUEST_LABEL[kind as ServiceRequest['kind']]?.label ?? kind;
  }

  protected requestIcon(kind: string): IconName {
    return REQUEST_LABEL[kind as ServiceRequest['kind']]?.icon ?? 'bell';
  }

  protected optionNames(i: OrderDoc['items'][number]) {
    return i.options.map((x) => x.name).join(', ');
  }

  protected itemSummary(o: OrderDoc) {
    return o.items.filter((i) => i.status !== 'cancelled').map((i) => `${i.quantity}× ${i.name}`).join(', ');
  }

  // ---------------------------------------------------------------- actions
  private async run(id: string, work: () => Promise<unknown>, success?: string) {
    if (this.busy().has(id)) return;
    this.busy.update((s) => new Set(s).add(id));
    try {
      await work();
      if (success) this.toast.success(success);
      await this.load();
    } catch (err) {
      this.toast.error(opsError(err));
      void this.load();
    } finally {
      this.busy.update((s) => {
        const n = new Set(s);
        n.delete(id);
        return n;
      });
    }
  }

  protected openTable(t: FloorTable) {
    return this.run(t.id, () => firstValueFrom(this.http.post(`${this.api}/api/v1/tables/${t.id}/session`, null)), `Table ${t.label} is open`);
  }

  protected confirmSession(t: FloorTable) {
    const s = t.session;
    if (!s) return;
    return this.run(s.id, () => firstValueFrom(this.http.post(`${this.api}/api/v1/sessions/${s.id}/confirm`, null)), 'Sent to the kitchen');
  }

  protected confirmOrder(o: OrderDoc) {
    return this.run(o.id, () => firstValueFrom(this.http.post(`${this.api}/api/v1/orders/${o.id}/confirm`, null)), `Order #${o.orderNumber} confirmed`);
  }

  protected serve(o: OrderDoc) {
    return this.run(o.id, () => firstValueFrom(this.http.post(`${this.api}/api/v1/orders/${o.id}/serve`, null)), `Order #${o.orderNumber} served`);
  }

  protected setRequest(r: ServiceRequest, status: 'acknowledged' | 'resolved') {
    return this.run(r.id, () => firstValueFrom(this.http.post(`${this.api}/api/v1/requests/${r.id}/status`, { status })));
  }

  protected openSheet(t: FloorTable) {
    this.selectedId.set(t.id);
    this.picking.set(false);
  }

  protected closeSheet() {
    this.selectedId.set(null);
    this.picking.set(false);
  }

  protected async startPicking() {
    this.picking.set(true);
    this.cart.set([]);
    this.orderNote.set('');
    this.orderKey = null;
    if (!this.menu()) {
      try {
        this.menu.set(await firstValueFrom(this.http.get<AdminMenu>(`${this.api}/api/v1/menu`)));
      } catch (err) {
        this.toast.error(opsError(err));
        this.picking.set(false);
      }
    }
  }

  protected addLine(line: PickedLine) {
    this.orderKey = null; // the intent changed
    this.cart.update((c) => {
      const existing = c.find((l) => l.key === line.key);
      return existing
        ? c.map((l) => (l.key === line.key ? { ...l, quantity: Math.min(l.quantity + line.quantity, 50) } : l))
        : [...c, line];
    });
  }

  protected removeLine(key: string) {
    this.orderKey = null;
    this.cart.update((c) => c.filter((l) => l.key !== key));
  }

  protected async sendOrder() {
    const t = this.selected();
    if (!t || !this.cart().length) return;
    this.orderKey ??= newIdempotencyKey(); // reused if this exact order is retried
    const key = this.orderKey;
    await this.run(
      `order-${t.id}`,
      async () => {
        await firstValueFrom(
          this.http.post(
            `${this.api}/api/v1/tables/${t.id}/orders`,
            {
              items: this.cart().map((l) => ({
                menuItemId: l.menuItemId, variantId: l.variantId, optionIds: l.optionIds, quantity: l.quantity, note: l.note || null,
              })),
              note: this.orderNote().trim() || null,
            },
            { headers: { 'Idempotency-Key': key } },
          ),
        );
        this.cart.set([]);
        this.orderKey = null;
        this.picking.set(false);
      },
      `Order sent for table ${t.label}`,
    );
  }
}
