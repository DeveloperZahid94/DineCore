import { HttpClient } from '@angular/common/http';
import {
  ChangeDetectionStrategy, Component, DestroyRef, ElementRef, computed, effect, inject, signal, untracked,
} from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { API_URL, AuthStore, BranchStore, RealtimeService, ToastService } from '@dinecore/web-core';
import { debounce, elapsedLabel, minutesSince, opsError, timeIn } from '../orders/ops-shared';
import { IconComponent, type IconName } from '@dinecore/ui';

type KdsItemStatus = 'pending' | 'preparing' | 'ready';
interface KdsItem {
  id: string; name: string; variantName: string | null; quantity: number; note: string | null;
  status: KdsItemStatus; options: string[];
  prepMinutes?: number; startedAt?: string | null; fireAt?: string | null; readyBy?: string | null;
}
/** Tap cycle on the kitchen screen: waiting -> cooking -> ready, and ready -> cooking to undo. */
const NEXT_ITEM: Record<KdsItemStatus, KdsItemStatus> = { pending: 'preparing', preparing: 'ready', ready: 'preparing' };
interface KdsTicket {
  id: string; orderId: string; orderNumber: number; tableLabel: string; stationId: string | null;
  stationName: string | null; status: KdsStatus; orderNote: string | null; createdAt: string;
  acceptedAt: string | null; startedAt: string | null; readyAt: string | null; version: number; items: KdsItem[] | null;
  /** The guest wants every dish at once: follow the "Start in" countdowns. */
  serveTogether?: boolean;
}
type KdsStatus = 'new' | 'accepted' | 'preparing' | 'ready';
interface Station { id: string; name: string; color: string }

const STATION_KEY = 'dc.kds.station';
const SOUND_KEY = 'dc.kds.sound';

const COLUMNS: { status: KdsStatus; label: string; icon: IconName }[] = [
  { status: 'new', label: 'New', icon: 'bell' },
  { status: 'accepted', label: 'Accepted', icon: 'checkCircle' },
  { status: 'preparing', label: 'Cooking', icon: 'flame' },
  { status: 'ready', label: 'Ready', icon: 'serve' },
];

@Component({
  selector: 'dc-kitchen-page',
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './kitchen.page.html',
  styleUrl: './kitchen.page.scss',
  host: { '[class.fs]': 'fullscreen()' },
})
export class KitchenPage {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly branches = inject(BranchStore);
  private readonly realtime = inject(RealtimeService);
  private readonly toast = inject(ToastService);
  private readonly auth = inject(AuthStore);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  protected readonly columns = COLUMNS;
  protected readonly connected = this.realtime.connected;
  protected readonly tickets = signal<KdsTicket[]>([]);
  protected readonly stations = signal<Station[]>([]);
  protected readonly stationId = signal<string | null>(localStorage.getItem(STATION_KEY));
  protected readonly loading = signal(true);
  protected readonly error = signal('');
  protected readonly lastSynced = signal<Date | null>(null);
  protected readonly now = signal(Date.now());
  protected readonly flash = signal<ReadonlySet<string>>(new Set());
  protected readonly busy = signal<ReadonlySet<string>>(new Set());
  protected readonly soundOn = signal(localStorage.getItem(SOUND_KEY) === '1');
  protected readonly fullscreen = signal(false);
  protected readonly announcement = signal('');
  protected readonly canOperate = this.auth.can('kitchen.operate');

  protected readonly board = computed(() => {
    const by: Record<KdsStatus, KdsTicket[]> = { new: [], accepted: [], preparing: [], ready: [] };
    for (const t of this.tickets()) by[t.status]?.push(t);
    return by;
  });
  protected readonly total = computed(() => this.tickets().length);
  protected readonly syncedLabel = computed(() => {
    const d = this.lastSynced();
    return d ? timeIn(d.toISOString(), this.branches.current()?.timezone) : '—';
  });

  private known = new Set<string>();
  private firstLoad = true;
  private audio?: AudioContext;
  private loadSeq = 0;

  constructor() {
    const destroyRef = inject(DestroyRef);
    const tick = setInterval(() => this.now.set(Date.now()), 1000);
    const poll = setInterval(() => void this.load(), 30_000);
    const reload = debounce(() => void this.load(), 150);
    const off = this.realtime.on(
      ['order.created', 'order.updated', 'order.cancelled', 'kitchen.ticket.updated', 'order.ready', 'order.served'],
      reload,
    );
    const onFs = () => this.fullscreen.set(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange', onFs);
    destroyRef.onDestroy(() => {
      clearInterval(tick);
      clearInterval(poll);
      off();
      document.removeEventListener('fullscreenchange', onFs);
      void this.audio?.close();
    });

    void this.loadStations();
    effect(() => {
      this.branches.currentId();
      this.stationId();
      untracked(() => {
        this.firstLoad = true;
        this.known.clear();
        this.loading.set(true);
        void this.load();
      });
    });
  }

  // ---------------------------------------------------------------- data
  private async loadStations() {
    try {
      const res = await firstValueFrom(this.http.get<{ items: Station[] }>(`${this.api}/api/v1/stations`));
      this.stations.set(res.items);
      const saved = this.stationId();
      if (saved && !res.items.some((s) => s.id === saved)) this.pickStation(null);
    } catch {
      /* station filter is optional */
    }
  }

  async load() {
    const branchId = this.branches.currentId();
    if (!branchId) return;
    const seq = ++this.loadSeq;
    const station = this.stationId();
    try {
      const res = await firstValueFrom(
        this.http.get<{ items: KdsTicket[] }>(`${this.api}/api/v1/branches/${branchId}/kitchen`, {
          params: station ? { stationId: station } : {},
        }),
      );
      if (seq !== this.loadSeq) return;
      const items = res.items.map((t) => ({ ...t, items: t.items ?? [] }));
      const fresh = items.filter((t) => !this.known.has(t.id));
      items.forEach((t) => this.known.add(t.id));
      if (!this.firstLoad && fresh.length) this.announce(fresh);
      this.firstLoad = false;
      this.tickets.set(items);
      this.lastSynced.set(new Date());
      this.error.set('');
    } catch (err) {
      if (seq === this.loadSeq) this.error.set(opsError(err));
    } finally {
      if (seq === this.loadSeq) this.loading.set(false);
    }
  }

  private announce(fresh: KdsTicket[]) {
    const ids = new Set(fresh.map((t) => t.id));
    this.flash.set(ids);
    setTimeout(() => this.flash.set(new Set()), 4000);
    this.announcement.set(fresh.map((t) => `New order ${t.orderNumber} for table ${t.tableLabel}`).join('. '));
    if (this.soundOn()) this.chime();
  }

  // ---------------------------------------------------------------- actions (optimistic)
  protected async setStatus(t: KdsTicket, status: KdsStatus) {
    if (this.busy().has(t.id)) return;
    const snapshot = this.tickets();
    this.mark(t.id, true);
    this.tickets.update((list) =>
      list.map((x) =>
        x.id === t.id
          ? {
              ...x,
              status,
              items: (x.items ?? []).map((i) => ({
                ...i,
                status: status === 'ready' ? 'ready' : status === 'preparing' && x.status === 'ready' ? 'pending' : i.status,
              })),
              readyAt: status === 'ready' ? new Date().toISOString() : x.readyAt,
            }
          : x,
      ),
    );
    try {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/tickets/${t.id}/status`, { status }));
    } catch (err) {
      this.tickets.set(snapshot);
      this.toast.error(opsError(err));
      void this.load();
    } finally {
      this.mark(t.id, false);
    }
  }

  protected async toggleItem(t: KdsTicket, item: KdsItem) {
    if (this.busy().has(item.id)) return;
    const next = NEXT_ITEM[item.status] ?? 'ready';
    const snapshot = this.tickets();
    this.mark(item.id, true);
    const startedAt = item.startedAt ?? new Date().toISOString();
    this.tickets.update((list) =>
      list.map((x) =>
        x.id === t.id
          ? { ...x, items: (x.items ?? []).map((i) => (i.id === item.id ? { ...i, status: next, startedAt } : i)) }
          : x,
      ),
    );
    try {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/order-items/${item.id}/status`, { status: next }));
      await this.load(); // ticket status and estimates follow the dish
    } catch (err) {
      this.tickets.set(snapshot);
      this.toast.error(opsError(err));
    } finally {
      this.mark(item.id, false);
    }
  }

  private mark(id: string, on: boolean) {
    this.busy.update((s) => {
      const n = new Set(s);
      if (on) n.add(id);
      else n.delete(id);
      return n;
    });
  }

  // ---------------------------------------------------------------- view helpers
  /** Right-hand cue for a dish: countdown to start, time left, late, or done. */
  protected itemCue(i: KdsItem): { text: string; tone: 'wait' | 'start' | 'cook' | 'late' | 'done' } {
    const now = this.now();
    if (i.status === 'ready') return { text: 'Ready', tone: 'done' };
    if (i.status === 'pending') {
      const start = i.fireAt ? new Date(i.fireAt).getTime() - now : 0;
      return start > 0 ? { text: `Start in ${this.clock(start)}`, tone: 'wait' } : { text: 'Start', tone: 'start' };
    }
    if (!i.readyBy) return { text: 'Cooking', tone: 'cook' };
    const left = new Date(i.readyBy).getTime() - now;
    return left >= 0 ? { text: `${this.clock(left)} left`, tone: 'cook' } : { text: `+${this.clock(-left)} late`, tone: 'late' };
  }

  private clock(ms: number) {
    const s = Math.round(ms / 1000);
    if (s >= 3600) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  protected itemAction(i: KdsItem) {
    return i.status === 'pending' ? 'Start' : i.status === 'preparing' ? 'Mark ready' : 'Undo ready';
  }

  protected pickStation(id: string | null) {
    this.stationId.set(id);
    if (id) localStorage.setItem(STATION_KEY, id);
    else localStorage.removeItem(STATION_KEY);
  }

  protected elapsed(t: KdsTicket): string {
    return elapsedLabel(t.status === 'ready' ? t.readyAt : t.createdAt, this.now());
  }

  protected urgency(t: KdsTicket): 'ok' | 'warn' | 'late' {
    if (t.status === 'ready') return minutesSince(t.readyAt, this.now()) > 5 ? 'warn' : 'ok';
    const m = minutesSince(t.createdAt, this.now());
    return m > 20 ? 'late' : m > 10 ? 'warn' : 'ok';
  }

  protected readyCount(t: KdsTicket): number {
    return (t.items ?? []).filter((i) => i.status === 'ready').length;
  }

  protected stationColor(t: KdsTicket): string | null {
    return this.stations().find((s) => s.id === t.stationId)?.color ?? null;
  }

  protected async toggleSound() {
    const on = !this.soundOn();
    this.soundOn.set(on);
    localStorage.setItem(SOUND_KEY, on ? '1' : '0');
    if (on) {
      this.audio ??= new AudioContext();
      await this.audio.resume();
      this.chime();
    }
  }

  private chime() {
    try {
      this.audio ??= new AudioContext();
      const ctx = this.audio;
      const start = ctx.currentTime;
      [880, 1320].forEach((freq, i) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.0001, start + i * 0.16);
        gain.gain.exponentialRampToValueAtTime(0.25, start + i * 0.16 + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + i * 0.16 + 0.35);
        osc.connect(gain).connect(ctx.destination);
        osc.start(start + i * 0.16);
        osc.stop(start + i * 0.16 + 0.4);
      });
    } catch {
      /* audio unavailable */
    }
  }

  protected async toggleFullscreen() {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await this.host.requestFullscreen();
    } catch {
      this.toast.error('Full screen is not available on this device.');
    }
  }
}
