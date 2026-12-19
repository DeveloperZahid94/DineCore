import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { toMinor } from '@dinecore/domain';
import { IconComponent, MoneyPipe, RevealDirective, SheetComponent, SpotlightDirective, type IconName } from '@dinecore/ui';
import { API_URL, AuthStore, BranchStore, RealtimeService, ToastService, newIdempotencyKey } from '@dinecore/web-core';
import { ORDER_STATUS, TenantFormat, debounce, isPickupReady, opsError, readyItems, timeIn, waitLabel, type OrderDoc } from '../orders/ops-shared';
import { MenuPickerComponent, type AdminMenu, type PickedLine } from './menu-picker.component';
import { FloorPlanComponent, type PlanShape, type PlanTable } from './floor-plan.component';
import { ReservationsComponent, type BookableTable } from './reservations.component';
import { MOVE_LABEL, isLongStay, isReservedSoon, type TableMove } from './floor-shared';
import { ServiceTeamComponent, assignLabel, type ServiceBoard } from './service-team.component';

interface FloorSession {
  id: string; status: 'open' | 'bill_requested'; confirmed: boolean; openedAt: string; guests: number;
  activeOrders: number; readyOrders: number; awaitingConfirmation: number; openRequests: string[];
  subtotal: string; billStatus: string | null;
  linkedTables: { tableId: string; label: string }[]; partySize: number | null;
  waiterId: string | null; waiterName: string | null;
}
interface FloorTable {
  id: string; areaId: string; label: string; seats: number; isActive: boolean;
  posX: number | null; posY: number | null; shape: PlanShape;
  session: FloorSession | null;
  /** Served by another waiter (waiters only see their own tables). */
  otherWaiter?: boolean;
  /** Merged into another table's session (one bill). */
  linkedTo: { sessionId: string; tableId: string; label: string } | null;
  /** Next booking within three hours. */
  reservation: { id: string; startsAt: string; partySize: number; guestName: string | null } | null;
}
interface Floor {
  areas: { id: string; name: string }[]; tables: FloorTable[];
  stats: { avgDiningMinutes: number | null; turnsToday: number; reservationsToday: number };
}
type MoveKind = 'transfer' | 'merge' | 'order';
interface ServiceRequest {
  id: string; kind: 'waiter' | 'bill' | 'water' | 'cutlery'; note: string | null; status: 'open' | 'acknowledged';
  tableLabel: string; tableId: string; sessionId: string; createdAt: string; acknowledgedAt: string | null; acknowledgedBy: string | null;
  /** The table's waiter (the call went to them first). */
  assignedTo: string | null; assignedName: string | null; mine: boolean;
  /** Still open after the branch's wait, or nobody has the table: everyone should help. */
  escalated: boolean;
}
type TableState = 'free' | 'reserved' | 'linked' | 'occupied' | 'confirm' | 'ready' | 'bill' | 'busy';
type Tab = 'tables' | 'ready' | 'requests' | 'bookings' | 'history';

const STATE_LABEL: Record<TableState, string> = {
  free: 'Free', reserved: 'Reserved', linked: 'Merged', occupied: 'Seated', confirm: 'Confirm order', ready: 'Food ready', bill: 'Bill requested',
  busy: 'Another waiter',
};
const STATE_ICON: Record<TableState, IconName> = {
  free: 'chair', reserved: 'calendarClock', linked: 'merge', occupied: 'users', confirm: 'alert', ready: 'serve', bill: 'receipt',
  busy: 'lock',
};
const VIEW_KEY = 'dc.floor.view';
const REQUEST_LABEL: Record<ServiceRequest['kind'], { label: string; icon: IconName }> = {
  waiter: { label: 'Needs a waiter', icon: 'hand' },
  bill: { label: 'Asked for the bill', icon: 'receipt' },
  water: { label: 'Wants water', icon: 'water' },
  cutlery: { label: 'Needs cutlery', icon: 'cutlery' },
};

/** What the floor shows: tables and their sessions, orders and dishes, calls, bills, shifts. */
const WAITER_TOPICS = [
  'floor.changed', 'table.session.opened', 'table.session.closed', 'table.session.merged', 'table.session.moved', 'table.assigned',
  'order.created', 'order.updated', 'order.ready', 'order.served', 'order.cancelled', 'order.moved', 'kitchen.ticket.updated',
  'service.request.created', 'service.request.updated', 'bill.requested', 'bill.generated',
  'payment.recorded', 'payment.reversed', 'payment.claimed', 'payment.claim.decided', 'staff.shift', 'reservation.changed',
];

@Component({
  selector: 'dc-waiter-page',
  imports: [FormsModule, MoneyPipe, SheetComponent, MenuPickerComponent, IconComponent, SpotlightDirective, RevealDirective, FloorPlanComponent, ReservationsComponent, ServiceTeamComponent],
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
  protected readonly stateIcon = STATE_ICON;
  protected readonly moveLabel = MOVE_LABEL;
  protected get legendStates(): TableState[] {
    const base: TableState[] = ['free', 'reserved', 'occupied', 'confirm', 'ready', 'bill', 'linked'];
    return (this.floor()?.tables ?? []).some((t) => t.otherWaiter) ? [...base, 'busy'] : base;
  }

  protected readonly tab = signal<Tab>('tables');
  /** Tables view: the drawn room (default) or the card grid. */
  protected readonly view = signal<'plan' | 'grid'>(readView());
  protected readonly moves = signal<TableMove[] | null>(null);
  protected readonly floor = signal<Floor | null>(null);
  protected readonly orders = signal<OrderDoc[]>([]);
  protected readonly requests = signal<ServiceRequest[]>([]);
  /** Calls for me first, then calls that need anyone, then the rest. */
  protected readonly sortedRequests = computed(() => {
    const rank = (r: ServiceRequest) => (r.mine ? 0 : r.escalated ? 1 : 2);
    return [...this.requests()].sort((a, b) => rank(a) - rank(b) || a.createdAt.localeCompare(b.createdAt));
  });
  protected readonly board = signal<ServiceBoard | null>(null);
  protected readonly meId = computed(() => this.auth.user()?.id ?? '');
  private seenEscalated = new Set<string>();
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
  /** Optional, off by default: bring every dish of this order at once. */
  protected readonly together = signal(false);
  private orderKey: string | null = null;

  // Moving guests / orders between tables
  protected readonly moving = signal<{ kind: MoveKind; order?: OrderDoc } | null>(null);
  protected readonly moveTarget = signal<string | null>(null);
  protected readonly moveReason = signal('');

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
  protected readonly stats = computed(() => this.floor()?.stats ?? null);
  /** The same tables, drawn where they stand in the room. */
  protected readonly planAreas = computed(() => {
    this.now();
    return this.areas().map((a) => ({
      ...a,
      plan: a.tables.map<PlanTable>((t) => {
        const st = this.state(t);
        return {
          id: t.id, label: t.label, seats: t.seats, shape: t.shape ?? 'square', x: t.posX, y: t.posY, state: st,
          meta: this.planMeta(t, st), linkedToId: t.linkedTo?.tableId ?? null, inactive: !t.isActive, alert: this.longStay(t),
          ariaLabel: `Table ${t.label}, ${STATE_LABEL[st]}${t.session ? ', seated ' + this.wait(t.session.openedAt) : ''}`,
        };
      }),
    }));
  });
  /** Tables offered when booking or seating a reservation. */
  protected readonly bookable = computed<BookableTable[]>(() => {
    const f = this.floor();
    if (!f) return [];
    const area = new Map(f.areas.map((a) => [a.id, a.name]));
    return f.tables
      .filter((t) => t.isActive)
      .map((t) => ({ id: t.id, label: t.label, seats: t.seats, area: area.get(t.areaId) ?? '', free: !t.session && !t.linkedTo && !t.otherWaiter }));
  });
  /** Tables a party, a merge or an order can go to. */
  protected readonly moveCandidates = computed(() => {
    const m = this.moving();
    const t = this.selected();
    if (!m || !t) return [];
    const linked = new Set(t.session?.linkedTables.map((l) => l.tableId) ?? []);
    return (this.floor()?.tables ?? []).filter((c) => {
      if (!c.isActive || c.otherWaiter) return false;
      if (m.kind === 'order') return c.label !== m.order?.tableLabel; // anywhere else, incl. tables merged with this one
      if (c.id === t.id) return false;
      if (m.kind === 'transfer') return !c.session && !c.linkedTo;
      return !c.linkedTo && !linked.has(c.id); // merge
    });
  });
  /** Orders with food at the pass: any ready dish (default), or all of them for "together" orders. */
  protected readonly readyOrders = computed(() => this.orders().filter((o) => isPickupReady(o)));
  protected readonly heldOrders = computed(() => this.orders().filter((o) => o.status === 'awaiting_confirmation'));
  protected readonly counts = computed(() => {
    const tables = this.floor()?.tables ?? [];
    return {
      occupied: tables.filter((t) => t.session || t.linkedTo || t.otherWaiter).length,
      free: tables.filter((t) => !t.session && !t.linkedTo && !t.otherWaiter && t.isActive).length,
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
    const off = this.realtime.on(WAITER_TOPICS, reload);
    const tick = setInterval(() => this.now.set(Date.now()), 30_000);
    // A safety net for missed events; a hidden tab skips it and catches up when shown again.
    const poll = setInterval(() => {
      if (!document.hidden) void this.load();
    }, 45_000);
    const onVisible = () => {
      if (!document.hidden) reload();
    };
    document.addEventListener('visibilitychange', onVisible);
    destroyRef.onDestroy(() => {
      off();
      clearInterval(tick);
      clearInterval(poll);
      document.removeEventListener('visibilitychange', onVisible);
    });
    effect(() => {
      this.branches.currentId();
      untracked(() => {
        this.firstLoad = true;
        this.loading.set(true);
        this.selectedId.set(null);
        this.moves.set(null);
        void this.load();
      });
    });
    effect(() => {
      if (this.tab() === 'history') untracked(() => void this.loadMoves());
    });
  }

  protected setView(v: 'plan' | 'grid') {
    this.view.set(v);
    try {
      localStorage.setItem(VIEW_KEY, v);
    } catch {
      /* private mode */
    }
  }

  async loadMoves() {
    const b = this.branches.currentId();
    if (!b) return;
    try {
      const res = await firstValueFrom(this.http.get<{ items: TableMove[] }>(`${this.api}/api/v1/branches/${b}/table-moves`));
      this.moves.set(res.items);
    } catch (err) {
      this.toast.error(opsError(err));
    }
  }

  // ---------------------------------------------------------------- data
  async load() {
    const b = this.branches.currentId();
    if (!b) return;
    const seq = ++this.seq;
    try {
      const [floor, orders, requests, board] = await Promise.all([
        firstValueFrom(this.http.get<Floor>(`${this.api}/api/v1/branches/${b}/floor`)),
        firstValueFrom(this.http.get<{ items: OrderDoc[] }>(`${this.api}/api/v1/branches/${b}/orders`, { params: { scope: 'active' } })),
        firstValueFrom(this.http.get<{ items: ServiceRequest[] }>(`${this.api}/api/v1/branches/${b}/requests`)),
        // The service board is extra: the floor still works without it.
        firstValueFrom(this.http.get<ServiceBoard>(`${this.api}/api/v1/branches/${b}/service-board`)).catch(() => null),
      ]);
      if (seq !== this.seq) return;
      // Alert once per batch of dishes that reach the pass.
      const readyKey = (o: OrderDoc) => `${o.id}:${readyItems(o).map((i) => i.id).join(',')}`;
      const newReady = orders.items.filter((o) => isPickupReady(o) && !this.seenReady.has(readyKey(o)));
      // Calls routed to me are announced by the shift store; here: calls with no
      // waiter, and calls another waiter has left too long ("can you help?").
      const newReq = requests.items.filter((r) => !this.seenRequests.has(r.id) && !r.mine && !r.assignedTo);
      const newEscalated = requests.items.filter((r) => r.escalated && r.assignedTo && !r.mine && !this.seenEscalated.has(r.id));
      // Remember only what is on the floor now, so these sets never grow over a long shift.
      this.seenEscalated = new Set(requests.items.filter((r) => r.escalated).map((r) => r.id));
      this.seenReady = new Set(orders.items.filter((o) => isPickupReady(o)).map(readyKey));
      this.seenRequests = new Set(requests.items.map((r) => r.id));
      if (!this.firstLoad && newEscalated.length && !newReady.length && !newReq.length) {
        navigator.vibrate?.([80, 40, 80]);
        this.toast.show(`Table ${newEscalated[0].tableLabel} is still waiting for ${newEscalated[0].assignedName ?? 'their waiter'} — can you help?`, 'error', 8000);
      }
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
      this.board.set(board);
      this.error.set('');
      if (this.tab() === 'history') void this.loadMoves();
    } catch (err) {
      if (seq === this.seq) this.error.set(opsError(err));
    } finally {
      if (seq === this.seq) this.loading.set(false);
    }
  }

  /** Give a table to someone, take it yourself, or ('' ) leave it with nobody. */
  protected async assignWaiter(sessionId: string, waiterId: string) {
    try {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/sessions/${sessionId}/assign`, { waiterId: waiterId || null }));
      const who = this.board()?.assignable.find((a) => a.userId === waiterId);
      this.toast.success(waiterId === this.meId() ? 'This table is yours'
        : who && !who.onShift ? `${who.name}'s shift started · the table is theirs`
        : waiterId ? `Table given to ${who?.name ?? 'them'}` : 'Table has no waiter now');
      void this.load();
    } catch (err) {
      this.toast.error(opsError(err));
    }
  }

  protected readonly assignLabel = assignLabel;

  protected firstName(name: string | null) {
    return (name ?? '').split(/\s+/)[0];
  }

  // ---------------------------------------------------------------- view helpers
  protected state(t: FloorTable): TableState {
    const s = t.session;
    if (!s) {
      if (t.otherWaiter) return 'busy';
      if (t.linkedTo) return 'linked';
      return isReservedSoon(t.reservation?.startsAt, this.now()) ? 'reserved' : 'free';
    }
    if (s.awaitingConfirmation > 0) return 'confirm';
    if (s.status === 'bill_requested' || s.openRequests.includes('bill')) return 'bill';
    if (s.readyOrders > 0) return 'ready';
    return 'occupied';
  }

  protected wait(iso: string | null) {
    return waitLabel(iso, this.now());
  }

  /** Seated longer than usual here (based on the last 30 days). */
  protected longStay(t: FloorTable) {
    return !!t.session && isLongStay(t.session.openedAt, this.stats()?.avgDiningMinutes, this.now());
  }

  private planMeta(t: FloorTable, st: TableState): string {
    if (t.otherWaiter) return 'busy';
    if (t.session) {
      const m = Math.max(0, Math.floor((this.now() - new Date(t.session.openedAt).getTime()) / 60_000));
      return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`;
    }
    if (st === 'linked') return `+${t.linkedTo?.label}`;
    if (t.reservation) return this.time(t.reservation.startsAt);
    return `${t.seats} seats`;
  }

  protected pickOnPlan(id: string) {
    const t = this.floor()?.tables.find((x) => x.id === id);
    if (t) this.openSheet(t);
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

  protected readySummary(o: OrderDoc) {
    return readyItems(o).map((i) => `${i.quantity}× ${i.name}`).join(', ');
  }

  /** Dishes still in the kitchen, with the time the last one should be ready. */
  protected cookingSummary(o: OrderDoc) {
    const cooking = o.items.filter((i) => i.status === 'pending' || i.status === 'preparing');
    return cooking.map((i) => `${i.quantity}× ${i.name}`).join(', ');
  }

  protected readyCount(o: OrderDoc) {
    return readyItems(o).length;
  }

  /** When the first dish of this pickup reached the pass. */
  protected readySince(o: OrderDoc) {
    return readyItems(o).map((i) => i.readyAt).filter((x): x is string => !!x).sort()[0] ?? o.readyAt;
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
    if (t.otherWaiter) {
      this.toast.show(`Table ${t.label} is served by another waiter`, 'info');
      return;
    }
    this.selectedId.set(t.id);
    this.picking.set(false);
    this.moving.set(null);
  }

  protected openById(id: string) {
    this.selectedId.set(id);
    this.picking.set(false);
    this.moving.set(null);
  }

  protected closeSheet() {
    this.selectedId.set(null);
    this.picking.set(false);
    this.moving.set(null);
  }

  // ---------------------------------------------------------------- move, merge, split
  protected startMove(kind: MoveKind, order?: OrderDoc) {
    this.moving.set({ kind, order });
    this.moveTarget.set(null);
    this.moveReason.set('');
  }

  protected moveTitle(): string {
    const m = this.moving();
    const t = this.selected();
    if (!m || !t) return '';
    if (m.kind === 'transfer') return `Move table ${t.label}'s guests to…`;
    if (m.kind === 'merge') return `Join a table to table ${t.label}`;
    return `Move order #${m.order?.orderNumber} to…`;
  }

  protected moveHint(): string {
    const m = this.moving();
    if (!m) return '';
    if (m.kind === 'transfer') return 'Orders, requests and the bill go with them. Only free tables are shown.';
    if (m.kind === 'merge') return 'The tables share one bill. If the other table already has guests, their orders join this bill.';
    return 'The order goes on the other table\'s bill (a free table is opened). Unpaid bills on both tables are recalculated.';
  }

  protected linkedNames(t: FloorTable) {
    return (t.session?.linkedTables ?? []).map((l) => l.label).join(', ');
  }

  protected candidateState(t: FloorTable) {
    return STATE_LABEL[this.state(t)];
  }

  protected async confirmMove() {
    const m = this.moving();
    const t = this.selected();
    const target = this.moveTarget();
    if (!m || !t || !target) return;
    const reason = this.moveReason().trim() || null;
    const to = this.floor()?.tables.find((x) => x.id === target);
    await this.run(`move-${t.id}`, async () => {
      if (m.kind === 'transfer' && t.session) {
        await firstValueFrom(this.http.post(`${this.api}/api/v1/sessions/${t.session.id}/transfer`, { toTableId: target, reason }));
        this.selectedId.set(target); // follow the party
      } else if (m.kind === 'merge' && t.session) {
        await firstValueFrom(this.http.post(`${this.api}/api/v1/sessions/${t.session.id}/merge`, { tableId: target, reason }));
      } else if (m.kind === 'order' && m.order) {
        await firstValueFrom(this.http.post(`${this.api}/api/v1/orders/${m.order.id}/move`, { toTableId: target, reason }));
      }
      this.moving.set(null);
    }, m.kind === 'transfer' ? `Guests moved to table ${to?.label}` : m.kind === 'merge' ? `Table ${to?.label} joined table ${t.label}` : `Order #${m.order?.orderNumber} moved to table ${to?.label}`);
  }

  protected unmerge(tableId: string, label: string) {
    return this.run(`split-${tableId}`, () => firstValueFrom(this.http.post(`${this.api}/api/v1/tables/${tableId}/unmerge`, {})), `Table ${label} is separate again`);
  }

  protected seatReservation(t: FloorTable) {
    const r = t.reservation;
    if (!r) return;
    return this.run(`seat-${r.id}`, () => firstValueFrom(this.http.post(`${this.api}/api/v1/reservations/${r.id}/seat`, { tableId: t.id })),
      `${r.guestName ?? 'Booking'} seated at table ${t.label}`);
  }

  protected onSeated(tableId: string) {
    this.tab.set('tables');
    void this.load().then(() => this.openById(tableId));
  }

  protected async startPicking() {
    this.picking.set(true);
    this.cart.set([]);
    this.orderNote.set('');
    this.together.set(false);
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
              serveTogether: this.together(),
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

function readView(): 'plan' | 'grid' {
  try {
    return localStorage.getItem(VIEW_KEY) === 'grid' ? 'grid' : 'plan';
  } catch {
    return 'plan';
  }
}
