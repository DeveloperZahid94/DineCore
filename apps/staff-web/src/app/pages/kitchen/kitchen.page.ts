import { HttpClient } from '@angular/common/http';
import {
  ChangeDetectionStrategy, Component, DestroyRef, ElementRef, computed, effect, inject, signal, untracked,
} from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { API_URL, AuthStore, BranchStore, RealtimeService, ToastService, safeStorage } from '@dinecore/web-core';
import { debounce, elapsedLabel, minutesSince, opsError, timeIn } from '../orders/ops-shared';
import { IconComponent, type IconName } from '@dinecore/ui';
import { DEFAULT_VOICE, renderAnnouncement, speak, speechAvailable, type VoiceSettings } from './voice';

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

/** Any of these counts as the touch a browser needs before a page may play sound. */
const UNLOCK_EVENTS = ['pointerdown', 'keydown', 'touchend'] as const;

@Component({
  selector: 'dc-kitchen-page',
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './kitchen.page.html',
  styleUrl: './kitchen.page.scss',
  // A wall screen in a bright kitchen: always dark, whatever the app's theme.
  host: { class: 'dc-theme-dark', '[class.fs]': 'fullscreen()' },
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
  protected readonly stationId = signal<string | null>(safeStorage.get(STATION_KEY));
  protected readonly loading = signal(true);
  protected readonly error = signal('');
  protected readonly lastSynced = signal<Date | null>(null);
  protected readonly now = signal(Date.now());
  protected readonly flash = signal<ReadonlySet<string>>(new Set());
  protected readonly busy = signal<ReadonlySet<string>>(new Set());
  /** The saved choice on this device: stays on until someone turns it off. */
  protected readonly soundOn = signal(safeStorage.get(SOUND_KEY) === '1');
  /**
   * Sound is on, but the browser has not let this page play it yet (every page load
   * needs one touch). The first touch anywhere starts it; nothing has to be set again.
   */
  protected readonly soundBlocked = signal(safeStorage.get(SOUND_KEY) === '1');
  protected readonly fullscreen = signal(false);
  protected readonly announcement = signal('');
  protected readonly canOperate = this.auth.can('kitchen.operate');
  /** This branch's spoken message for new orders (Settings → Kitchen). */
  protected readonly voice = signal<VoiceSettings>(DEFAULT_VOICE);
  protected readonly canSpeak = speechAvailable();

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
    const offVoice = this.realtime.on(['kitchen.settings.updated'], () => void this.loadVoice());
    const onFs = () => this.fullscreen.set(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange', onFs);
    destroyRef.onDestroy(() => {
      clearInterval(tick);
      clearInterval(poll);
      off();
      offVoice();
      if (this.canSpeak) window.speechSynthesis.cancel();
      document.removeEventListener('fullscreenchange', onFs);
      void this.audio?.close();
    });

    // Saved "sound on": start it at once if the browser allows, otherwise on the first touch anywhere.
    const unlock = () => {
      if (!this.soundOn()) return;
      void this.startAudio().then((ok) => {
        if (ok) for (const e of UNLOCK_EVENTS) document.removeEventListener(e, unlock, true);
      });
    };
    for (const e of UNLOCK_EVENTS) document.addEventListener(e, unlock, true);
    destroyRef.onDestroy(() => { for (const e of UNLOCK_EVENTS) document.removeEventListener(e, unlock, true); });
    if (this.soundOn()) void this.startAudio();

    void this.loadStations();
    effect(() => {
      this.branches.currentId();
      this.stationId();
      untracked(() => {
        this.firstLoad = true;
        this.known.clear();
        this.loading.set(true);
        void this.load();
        void this.loadVoice();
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

  private async loadVoice() {
    const branchId = this.branches.currentId();
    if (!branchId) return;
    try {
      this.voice.set(await firstValueFrom(this.http.get<VoiceSettings>(`${this.api}/api/v1/branches/${branchId}/kitchen-voice`)));
    } catch {
      this.voice.set(DEFAULT_VOICE);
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
      // Only the tickets on the board now: an all-day screen must not collect every id it ever saw.
      this.known = new Set(items.map((t) => t.id));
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
    if (!this.soundOn()) return;
    this.chime();
    const v = this.voice();
    if (!v.enabled || !this.canSpeak) return;
    // One announcement per order, even when it reaches several stations.
    const byOrder = new Map<string, KdsTicket[]>();
    for (const t of fresh) byOrder.set(t.orderId, [...(byOrder.get(t.orderId) ?? []), t]);
    setTimeout(() => {
      for (const group of byOrder.values()) {
        const first = group[0];
        const text = renderAnnouncement(v.template, {
          order: first.orderNumber, table: first.tableLabel,
          station: group.length === 1 ? first.stationName : null,
          dishes: group.flatMap((t) => (t.items ?? []).map((i) => ({ name: i.variantName ? `${i.name} ${i.variantName}` : i.name, quantity: i.quantity }))),
        });
        speak(text, v.lang, v.rate);
      }
    }, 700); // let the chime finish first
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
    if (id) safeStorage.set(STATION_KEY, id);
    else safeStorage.remove(STATION_KEY);
  }

  protected elapsed(t: KdsTicket): string {
    return elapsedLabel(t.status === 'ready' ? t.readyAt : t.createdAt, this.now());
  }

  protected urgency(t: KdsTicket): 'ok' | 'warn' | 'late' {
    if (t.status === 'ready') return minutesSince(t.readyAt, this.now()) > 5 ? 'warn' : 'ok';
    const m = minutesSince(t.createdAt, this.now());
    return m > 20 ? 'late' : m > 10 ? 'warn' : 'ok';
  }

  /** 0..1 for the timer ring: a full ring is "late" (20 min open, or 5 min waiting at the pass). */
  protected ring(t: KdsTicket): number {
    const m = t.status === 'ready' ? minutesSince(t.readyAt, this.now()) / 5 : minutesSince(t.createdAt, this.now()) / 20;
    return Math.min(Math.max(m, 0.02), 1);
  }

  protected placedAt(t: KdsTicket) {
    return timeIn(t.createdAt, this.branches.current()?.timezone);
  }

  protected readyCount(t: KdsTicket): number {
    return (t.items ?? []).filter((i) => i.status === 'ready').length;
  }

  protected stationColor(t: KdsTicket): string | null {
    return this.stations().find((s) => s.id === t.stationId)?.color ?? null;
  }

  /**
   * Make sure audio (and speech) may play. Must run inside a touch / key press the first
   * time on each page load, unless the browser already trusts this site. True when ready.
   */
  private async startAudio(): Promise<boolean> {
    try {
      const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return false;
      this.audio ??= new Ctor();
      await this.audio.resume();
      const ready = this.audio.state === 'running';
      if (ready && this.soundBlocked() && this.canSpeak) {
        // Some browsers only speak after a first, user-started utterance: a silent one.
        const u = new SpeechSynthesisUtterance(' ');
        u.volume = 0;
        window.speechSynthesis.speak(u);
      }
      this.soundBlocked.set(!ready);
      return ready;
    } catch {
      return false;
    }
  }

  protected async toggleSound() {
    // Sound is already on but waiting for this first touch: start it, don't switch it off.
    if (this.soundOn() && this.soundBlocked()) {
      if (await this.startAudio()) {
        this.chime();
        this.toast.success('Sound is on. New orders will chime' + (this.voice().enabled && this.canSpeak ? ' and be read aloud.' : '.'));
      } else {
        this.toast.error('This device won’t play sound. New orders still flash on screen.');
      }
      return;
    }
    const on = !this.soundOn();
    this.soundOn.set(on);
    safeStorage.set(SOUND_KEY, on ? '1' : '0');
    if (on) {
      try {
        this.soundBlocked.set(true);   // this tap starts it (and primes the voice)
        if (!(await this.startAudio())) throw new Error('no audio');
        this.chime();
        const v = this.voice();
        const talking = v.enabled && this.canSpeak;
        if (talking) setTimeout(() => speak(v.lang.startsWith('en') ? 'Voice announcements are on.' : 'OK', v.lang, v.rate), 700);
        this.toast.success(talking
          ? 'Sound on: a chime and a spoken message for every new order. Check the device volume.'
          : 'Sound on: you’ll hear a chime for every new order. Check the device volume.');
      } catch {
        this.toast.error('This device won’t play sound. New orders still flash on screen.');
      }
    } else {
      this.soundBlocked.set(false);
      if (this.canSpeak) window.speechSynthesis.cancel();
      this.toast.show('Sound off: new orders only flash on screen.', 'info');
    }
  }

  private chime() {
    if (this.audio && this.audio.state !== 'running') return; // not started yet: the first touch starts it
    try {
      this.audio ??= new AudioContext();
      const ctx = this.audio;
      const start = ctx.currentTime;
      [880, 1175, 1568].forEach((freq, i) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.0001, start + i * 0.16);
        gain.gain.exponentialRampToValueAtTime(0.5, start + i * 0.16 + 0.02);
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
