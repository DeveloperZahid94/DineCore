import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Injectable, NgZone, computed, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import type { Socket } from 'socket.io-client';
import type { GuestPayOption, GuestPosition, GuestSuggestion, OrderLocationMode, PayClaim, PlaceOrder, PublicMenu, ServiceStatus } from '@dinecore/contracts';
import { API_URL, REALTIME_URL, ServiceStatusStore, fillTemplate, mediaUrl, safeStorage, speak, warmUpVoices } from '@dinecore/web-core';

export type GuestOrderStatus =
  | 'awaiting_confirmation' | 'pending' | 'accepted' | 'preparing' | 'ready' | 'served' | 'completed' | 'cancelled';

export interface GuestOrder {
  id: string;
  orderNumber: number;
  status: GuestOrderStatus;
  subtotal: string;
  placedAt: string;
  readyAt: string | null;
  servedAt: string | null;
  cancelReason: string | null;
  /** The guest asked for every dish at once (otherwise each dish comes when ready). */
  serveTogether?: boolean;
  itemsTotal?: number;
  itemsReady?: number;
  itemsServed?: number;
  /** When the whole order should be ready. */
  readyBy?: string | null;
  items: GuestOrderItem[];
}

export type GuestItemStatus = 'pending' | 'preparing' | 'ready' | 'served' | 'cancelled';
export interface GuestOrderItem {
  id: string; name: string; variantName: string | null; quantity: number; lineTotal: string; note: string | null;
  options: { group: string; name: string }[];
  status?: GuestItemStatus;
  readyBy?: string | null;
  fireAt?: string | null;
}

export interface BillLine { description: string; quantity: number; unitPrice: string; lineTotal: string }
export interface BillCharge { name: string; kind: 'tax' | 'charge'; rate: string; amount: string; included: boolean }
export interface BillBreakdown {
  subtotal: string; serviceCharge: string; tax: string; total: string;
  items: BillLine[]; charges: BillCharge[];
}

export interface GuestSession {
  sessionId: string;
  status: 'open' | 'bill_requested' | 'closed';
  tableLabel: string;
  orders: GuestOrder[];
  openRequests: { id: string; kind: string; status: string; note?: string | null; comingName?: string | null }[];
  /** The table's waiter (first name only), once one is assigned. */
  waiter?: { name: string | null } | null;
  /** Issued by the cashier: itemised, with every tax line. */
  bill: (BillBreakdown & {
    billNumber: string; status: string; paid: string; remaining: string; taxRegistration: string | null; createdAt: string;
    splitMode?: 'equal' | 'by_guest' | 'custom' | null; parts?: GuestBillPart[];
  }) | null;
  /** Until the bill is issued: a live preview calculated by the server with the same rules. */
  estimate?: (BillBreakdown & { pricesIncludeTax: boolean }) | null;
  /** WhatsApp updates: offered when the restaurant has them on; phoneHint is set once this guest opted in. */
  whatsapp?: GuestWhatsApp;
  voice?: GuestVoice;
  /** Split bills: offered only on tables that allow it. */
  split?: { allowed: boolean; preference: SplitChoice | null; phones: number };
  /** This phone's rating of the visit (null until they rate). */
  review?: GuestReview | null;
  /** The restaurant allows "play while you wait" games at this table. */
  gamesAllowed?: boolean;
  /**
   * Ordering only at the restaurant. check: the branch's rule; here: what this phone showed;
   * waits: its orders wait for a waiter until it shares its location.
   */
  location?: { check: OrderLocationMode; here: 'inside' | 'unknown' | null; waits: boolean } | null;
  /** Scan to pay: offered on tables that allow it; claims are this table's "I've paid" (newest first). */
  onlinePay?: { allowed: boolean; options: GuestPayOption[]; claims: PayClaim[] };
}

export type SplitChoice = { mode: 'equal'; parts: number } | { mode: 'by_guest' };
export interface GuestBillPart {
  id: string; no: number; label: string; amount: string; paid: string; remaining: string; status: 'open' | 'paid'; mine: boolean;
  items: { name: string; quantity: number; total: string }[];
}

export interface GuestReview { rating: number; food: number | null; service: number | null; tags: string[]; comment: string | null }

export interface GuestWhatsApp { enabled: boolean; defaultCountryCode: string; phoneHint: string | null }
/** The restaurant's spoken messages for this phone (Settings → Kitchen → Guest voice). */
export interface GuestVoice { enabled: boolean; placed: string; ready: string; lang: string }

const VOICE_KEY = 'dc.guest.voice';
const SPOKEN_KEY = 'dc.guest.spoken';
const WAITER_KEY = 'dc.guest.waiter';

interface Stored { guestToken: string; sessionId: string; qrToken: string }
const KEY = 'dc.guest.v1';

/**
 * Guest state for one table session. The guest token is kept in sessionStorage
 * (per tab, never a cookie => no CSRF surface) and sent as X-Guest-Token.
 */
@Injectable({ providedIn: 'root' })
export class GuestStore {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly realtimeUrl = inject(REALTIME_URL);
  private readonly zone = inject(NgZone);
  private readonly service = inject(ServiceStatusStore);

  readonly mode = signal<'live' | 'demo'>('live');
  readonly menu = signal<PublicMenu | null>(null);
  readonly session = signal<GuestSession | null>(null);
  readonly connected = signal(false);
  readonly sessionEnded = signal(false);
  private stored = signal<Stored | null>(this.restore());
  private socket?: Socket;
  /** socket.io-client is fetched on first use, so the entry page stays small. */
  private connecting = false;
  /** One session request at a time; calls made meanwhile get one more, newer read. */
  private loading?: Promise<void>;
  private loadAgain = false;
  /** The guest can mute spoken messages on their phone (remembered on this device). */
  readonly voiceOn = signal(safeStorage.get(VOICE_KEY) !== '0');
  /** A short banner: who the waiter is, or that they are on their way to a call. */
  readonly notice = signal<{ initial: string; title: string; sub: string } | null>(null);
  private announcedWaiter = safeStorage.get(WAITER_KEY, 'session');
  private waiterTimer: ReturnType<typeof setTimeout> | undefined;
  /** Orders already announced as "on its way" (survives a page reload in this tab). */
  private spoken = new Set<string>(readSpoken());
  private sessionLoaded = false;

  readonly hasSession = computed(() => !!this.stored());
  readonly sessionId = computed(() => this.stored()?.sessionId ?? null);
  readonly activeOrders = computed(() =>
    (this.session()?.orders ?? []).filter((o) => !['served', 'completed', 'cancelled'].includes(o.status)),
  );
  /** Games are offered once something is ordered, on tables that allow them, while the table is open. */
  readonly canPlay = computed(() => {
    const s = this.session();
    return !!s?.gamesAllowed && s.status !== 'closed' && s.orders.some((o) => o.status !== 'cancelled');
  });
  /** Orders that reached "ready" or later (the games layer announces new ones). */
  readonly readyOrders = computed(() =>
    (this.session()?.orders ?? []).filter((o) => ['ready', 'served', 'completed'].includes(o.status)).length,
  );

  /** Resolve a QR token (restaurant/table names or why it is unavailable). */
  resolveQr(qrToken: string) {
    return firstValueFrom(
      this.http.get<{ restaurantName: string; branchName: string; tableLabel: string; brandColor: string | null; unavailableReason: string | null; unavailableMessage?: string;
                      locationCheck?: OrderLocationMode; theme?: string | null }>(
        `${this.api}/api/v1/public/qr/${encodeURIComponent(qrToken)}`,
      ),
    );
  }

  /** Same table, same tab: keep the existing guest token if it still works. */
  async resume(qrToken: string): Promise<boolean> {
    if (this.stored()?.qrToken !== qrToken) return false;
    try {
      await this.loadSession();
      return !!this.stored();
    } catch {
      return false;
    }
  }

  /** position: where the phone is, when the restaurant checks (null = it could not tell). */
  async join(qrToken: string, position?: GuestPosition | null) {
    if (await this.resume(qrToken)) return;
    const res = await firstValueFrom(
      this.http.post<{ guestToken: string; sessionId: string }>(`${this.api}/api/v1/public/sessions`,
        { qrToken, ...(position !== undefined ? { position } : {}) }),
    );
    this.persist({ guestToken: res.guestToken, sessionId: res.sessionId, qrToken });
    this.sessionEnded.set(false);
  }

  /** Show the restaurant this phone is here, so its orders stop waiting for a waiter. */
  async shareLocation(position: GuestPosition) {
    await firstValueFrom(this.http.post(`${this.api}/api/v1/public/location`, position, { headers: this.headers() }));
    await this.loadSession();
  }

  async startDemo() {
    this.mode.set('demo');
    // The demo restaurant is a separate chunk: real guests never download it.
    const { DEMO_MENU } = await import('../data/demo-menu');
    if (this.mode() === 'demo') this.menu.set(DEMO_MENU);
  }

  async loadMenu() {
    if (this.mode() === 'demo') return;
    const menu = await firstValueFrom(this.http.get<PublicMenu>(`${this.api}/api/v1/public/menu`, { headers: this.headers() }));
    // Uploaded media are API-relative; make them absolute for <img> / <model-viewer>.
    menu.items = menu.items.map((i) => ({ ...i, imageUrl: mediaUrl(this.api, i.imageUrl), modelUrl: mediaUrl(this.api, i.modelUrl) }));
    menu.restaurant.logoUrl = mediaUrl(this.api, menu.restaurant.logoUrl);
    this.menu.set(menu);
    void this.connect();
  }

  /** "Often ordered together" for the cart (live tables only; aggregates, no personal data). */
  async suggestions(itemIds: readonly string[]): Promise<GuestSuggestion[]> {
    if (this.mode() === 'demo' || !this.stored() || itemIds.length === 0) return [];
    const res = await firstValueFrom(
      this.http.get<{ items: GuestSuggestion[] }>(`${this.api}/api/v1/public/suggestions`, {
        headers: this.headers(),
        params: { items: [...new Set(itemIds)].slice(0, 30).join(',') },
      }),
    );
    return res.items;
  }

  /**
   * Socket events and every action ask for the session again. Requests never overlap, so an
   * older answer can never land after a newer one (an order going back from "ready" to
   * "preparing", a call announced twice). A call made while one is in flight resolves after
   * one more read that starts after it.
   */
  loadSession(): Promise<void> {
    if (this.mode() === 'demo' || !this.stored()) return Promise.resolve();
    if (this.loading) {
      this.loadAgain = true;
      return this.loading;
    }
    this.loading = (async () => {
      try {
        do {
          this.loadAgain = false;
          await this.fetchSession();
        } while (this.loadAgain && this.stored());
      } finally {
        this.loading = undefined;
        this.loadAgain = false;
      }
    })();
    return this.loading;
  }

  private async fetchSession() {
    try {
      const s = await firstValueFrom(this.http.get<GuestSession>(`${this.api}/api/v1/public/session`, { headers: this.headers() }));
      if (s.onlinePay) s.onlinePay.options = s.onlinePay.options.map((o) => ({ ...o, qrUrl: mediaUrl(this.api, o.qrUrl) }));
      this.announceOnTheWay(s);
      this.announceWaiter(s);
      this.announceAccepted(this.session(), s);
      this.session.set(s);
      if (s.status === 'closed') this.sessionEnded.set(true);
    } catch (err) {
      if (err instanceof HttpErrorResponse && err.status === 401) this.endSession();
      throw err;
    }
  }

  placeOrder(body: PlaceOrder, idempotencyKey: string) {
    warmUpVoices();
    return firstValueFrom(
      this.http.post<{ orderId: string; orderNumber: number; status: GuestOrderStatus; duplicate: boolean; readyInMinutes?: number }>(
        `${this.api}/api/v1/public/orders`,
        body,
        { headers: { ...this.headers(), 'Idempotency-Key': idempotencyKey } },
      ),
    )
      .then((res) => {
        // Confirmation, spoken right after the tap (browsers allow sound after a tap).
        if (!res.duplicate && res.status !== 'awaiting_confirmation') {
          this.say('placed', { order: res.orderNumber, minutes: res.readyInMinutes ?? 15 });
        }
        return res;
      })
      .finally(() => void this.loadSession().catch(() => undefined));
  }

  /** Ask for the bill; on tables that allow it, optionally split. */
  requestBill(split: SplitChoice | null) {
    return firstValueFrom(this.http.post(`${this.api}/api/v1/public/bill-request`, { split }, { headers: this.headers() })).finally(
      () => void this.loadSession().catch(() => undefined),
    );
  }

  /** "I've paid" (scanned the restaurant's payment QR). The amount is what is due, worked out by the server. */
  payClaim(optionId: string, partId: string | null, reference: string | null) {
    return firstValueFrom(
      this.http.post<PayClaim>(`${this.api}/api/v1/public/pay-claims`, { optionId, partId, reference }, { headers: this.headers() }),
    ).finally(() => void this.loadSession().catch(() => undefined));
  }

  withdrawPayClaim(id: string) {
    return firstValueFrom(this.http.post(`${this.api}/api/v1/public/pay-claims/${id}/withdraw`, {}, { headers: this.headers() })).finally(
      () => void this.loadSession().catch(() => undefined),
    );
  }

  async submitReview(review: GuestReview) {
    const saved = await firstValueFrom(this.http.post<GuestReview>(`${this.api}/api/v1/public/review`, review, { headers: this.headers() }));
    this.session.update((s) => (s ? { ...s, review: saved } : s));
    return saved;
  }

  toggleVoice() {
    const on = !this.voiceOn();
    this.voiceOn.set(on);
    safeStorage.set(VOICE_KEY, on ? '1' : '0');
    if (!on && typeof speechSynthesis !== 'undefined') speechSynthesis.cancel();
  }

  /** Speak one of the restaurant's messages in a smooth female voice (if the guest hasn't muted it). */
  private say(kind: 'placed' | 'ready', values: Record<string, string | number>) {
    const v = this.session()?.voice;
    if (!this.voiceOn() || !v?.enabled || this.mode() === 'demo') return;
    const text = fillTemplate(v[kind], {
      table: this.session()?.tableLabel ?? '', restaurant: this.menu()?.restaurant?.name ?? '', ...values,
    });
    speak(text, { lang: v.lang, rate: 0.95, pitch: 1.1, preferFemale: true });
  }

  /** Tell the guest who is looking after them, once per waiter (also after a change). */
  private announceWaiter(s: GuestSession) {
    const name = s.waiter?.name ?? null;
    if (!name || name === this.announcedWaiter || s.status === 'closed') return;
    this.announcedWaiter = name;
    safeStorage.set(WAITER_KEY, name, 'session');
    this.showNotice(name, `${name} is your waiter`, 'and will be with you shortly', `${name} is your waiter today and will be with you shortly.`, s);
  }

  /** A call this phone made was just accepted: say who is coming. */
  private announceAccepted(prev: GuestSession | null, s: GuestSession) {
    if (!prev || s.status === 'closed') return;
    const was = new Map(prev.openRequests.map((r) => [r.id, r.status]));
    const accepted = s.openRequests.find((r) => r.status === 'acknowledged' && was.get(r.id) === 'open' && r.kind !== 'bill');
    if (!accepted) return;
    const who = accepted.comingName ?? s.waiter?.name ?? 'A waiter';
    const what: Record<string, [string, string]> = {
      waiter: [`${who} is on the way`, 'They will be with you shortly'],
      water: [`${who} is bringing water`, 'It will be with you shortly'],
      cutlery: [`${who} is bringing cutlery`, 'It will be with you shortly'],
    };
    const [title, sub] = what[accepted.kind] ?? what['waiter'];
    this.showNotice(who, title, sub, `${title}. ${sub}.`, s);
  }

  private showNotice(name: string, title: string, sub: string, spoken: string, s: GuestSession) {
    this.notice.set({ initial: name.charAt(0).toUpperCase(), title, sub });
    clearTimeout(this.waiterTimer);
    this.waiterTimer = setTimeout(() => this.notice.set(null), 9000);
    const v = s.voice;
    if (this.voiceOn() && v?.enabled && this.mode() !== 'demo') {
      speak(spoken, { lang: v.lang, rate: 0.95, pitch: 1.1, preferFemale: true });
    }
  }

  /** Food left the kitchen: an order became ready (or, dish by dish, its first dishes did). Once per order. */
  private announceOnTheWay(s: GuestSession) {
    const onTheWay = s.orders.filter((o) =>
      o.status === 'ready' ||
      (!o.serveTogether && !['served', 'completed', 'cancelled'].includes(o.status) && (o.itemsReady ?? 0) > (o.itemsServed ?? 0)),
    );
    const fresh = onTheWay.filter((o) => !this.spoken.has(o.id));
    fresh.forEach((o) => this.spoken.add(o.id));
    if (fresh.length) safeStorage.set(SPOKEN_KEY, JSON.stringify([...this.spoken].slice(-100)), 'session');
    // The first load only learns what is already ready; it does not announce old news.
    if (this.sessionLoaded && fresh.length && s.status !== 'closed') {
      for (const o of fresh) this.say('ready', { order: o.orderNumber });
    }
    this.sessionLoaded = true;
  }

  cancelOrder(orderId: string) {
    return firstValueFrom(this.http.post(`${this.api}/api/v1/public/orders/${orderId}/cancel`, null, { headers: this.headers() })).finally(
      () => void this.loadSession().catch(() => undefined),
    );
  }

  /** Opt in to WhatsApp updates. `wording` is exactly what the guest agreed to (kept as proof). */
  async whatsappOptIn(phone: string, wording: string) {
    const w = await firstValueFrom(
      this.http.post<GuestWhatsApp>(`${this.api}/api/v1/public/whatsapp`, { phone, consent: true, wording }, { headers: this.headers() }),
    );
    this.session.update((s) => (s ? { ...s, whatsapp: w } : s));
  }

  async whatsappOptOut() {
    const w = await firstValueFrom(this.http.delete<GuestWhatsApp>(`${this.api}/api/v1/public/whatsapp`, { headers: this.headers() }));
    this.session.update((s) => (s ? { ...s, whatsapp: w } : s));
  }

  /** The "stop these messages" link from a WhatsApp message (no guest session needed). */
  stopInfo(token: string) {
    return firstValueFrom(this.http.get<{ restaurant: string; phoneHint: string; optedIn: boolean }>(`${this.api}/api/v1/public/whatsapp/stop/${token}`));
  }

  stopMessages(token: string) {
    return firstValueFrom(this.http.post<{ restaurant: string }>(`${this.api}/api/v1/public/whatsapp/stop`, { token }));
  }

  request(kind: 'waiter' | 'bill' | 'water' | 'cutlery', note: string | null = null) {
    return firstValueFrom(this.http.post(`${this.api}/api/v1/public/requests`, { kind, note }, { headers: this.headers() })).finally(
      () => void this.loadSession().catch(() => undefined),
    );
  }

  concierge(question: string) {
    return firstValueFrom(
      this.http.post<{ text: string; itemIds: string[] }>(`${this.api}/api/v1/public/ai/concierge`, { question }, { headers: this.headers() }),
    );
  }

  /** Messages for guests, or that the service is stopped (this restaurant's once a table is open). */
  serviceStatus() {
    return firstValueFrom(this.http.get<ServiceStatus>(`${this.api}/api/v1/public/service`, this.stored() ? { headers: this.headers() } : {}));
  }

  endSession() {
    this.sessionEnded.set(true);
    this.socket?.disconnect();
    this.socket = undefined;
  }

  private async connect() {
    if (this.socket || this.connecting || !this.stored()) return;
    this.connecting = true;
    let io: typeof import('socket.io-client').io;
    try {
      ({ io } = await import('socket.io-client'));
    } catch {
      return; // offline: the page still works, it just is not live
    } finally {
      this.connecting = false;
    }
    if (this.socket || !this.stored() || this.sessionEnded()) return;
    let first = true;
    this.socket = io(`${this.realtimeUrl}/guest`, {
      path: '/realtime',
      transports: ['websocket'],
      auth: (cb) => cb({ guestToken: this.stored()?.guestToken }),
      reconnectionDelayMax: 8000,
    });
    this.socket.on('connect', () =>
      this.zone.run(() => {
        this.connected.set(true);
        if (!first) void this.loadSession().catch(() => undefined); // catch up after reconnect
        first = false;
      }),
    );
    this.socket.on('disconnect', () => this.zone.run(() => this.connected.set(false)));
    this.socket.on('event', (e: { topic: string }) =>
      this.zone.run(() => {
        if (e.topic === 'service.changed') return void this.service.load();
        if (e.topic === 'table.session.closed') this.sessionEnded.set(true);
        void this.loadSession().catch(() => undefined);
      }),
    );
  }

  private headers() {
    return { 'X-Guest-Token': this.stored()?.guestToken ?? '' };
  }

  private persist(s: Stored) {
    this.stored.set(s);
    safeStorage.set(KEY, JSON.stringify(s), 'session');
  }

  private restore(): Stored | null {
    try {
      const raw = safeStorage.get(KEY, 'session');
      return raw ? (JSON.parse(raw) as Stored) : null;
    } catch {
      return null;
    }
  }
}

function readSpoken(): string[] {
  try {
    const list: unknown = JSON.parse(safeStorage.get(SPOKEN_KEY, 'session') ?? '[]');
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}
