import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { DatePipe, NgTemplateOutlet } from '@angular/common';
import { toMinor } from '@dinecore/domain';
import { IconComponent, MoneyPipe, SheetComponent } from '@dinecore/ui';
import { errorMessage } from '@dinecore/web-core';
import { GuestStore, type GuestOrder, type GuestOrderItem } from '../../state/guest.store';
import { WhatsAppOptInComponent } from './whatsapp-optin.component';
import { billPdf, saveFile, type PrintableBill } from './bill-pdf';

const STEPS = ['Sent', 'Accepted', 'Preparing', 'Ready', 'Served'] as const;
const STEP_INDEX: Record<string, number> = {
  awaiting_confirmation: 0, pending: 0, accepted: 1, preparing: 2, ready: 3, served: 4, completed: 4,
};
const LABEL: Record<string, string> = {
  awaiting_confirmation: 'Waiting for a waiter to confirm', pending: 'Sent to the kitchen', accepted: 'Accepted by the kitchen',
  preparing: 'Being prepared', ready: 'Ready — on its way to you', served: 'Served. Enjoy!', completed: 'Completed', cancelled: 'Cancelled',
};

@Component({
  selector: 'dc-orders-sheet',
  imports: [SheetComponent, MoneyPipe, DatePipe, IconComponent, NgTemplateOutlet, WhatsAppOptInComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dc-sheet [open]="open()" label="My orders" (closed)="closed.emit()">
      <header class="head">
        <h2>{{ ended() ? 'Thank you!' : 'My orders' }}</h2>
        <p>Table {{ session()?.tableLabel }}@if (waiterName()) { · <span class="your-waiter"><dc-icon name="user" [size]="13" />{{ waiterName() }}</span> } · <span class="live" [class.on]="guest.connected()">{{ guest.connected() ? 'live' : 'reconnecting…' }}</span>
          @if (session()?.voice?.enabled) {
            <button type="button" class="voice" [class.on]="guest.voiceOn()" (click)="guest.toggleVoice()" [attr.aria-pressed]="guest.voiceOn()"
                    [attr.aria-label]="guest.voiceOn() ? 'Mute spoken updates' : 'Turn on spoken updates'">
              <dc-icon [name]="guest.voiceOn() ? 'bell' : 'bellOff'" [size]="14" />{{ guest.voiceOn() ? 'Voice on' : 'Voice off' }}
            </button>
          }
        </p>
      </header>

      @if (ended()) {
        <div class="thanks">
          <span class="thanks-ico" aria-hidden="true"><dc-icon name="star" [size]="34" /></span>
          <p>Your table is closed. We hope to see you again soon!</p>
        </div>
      } @else {
        @if (guest.canPlay() && guest.activeOrders().length) {
          <!-- While the food is being made: the game invitation is the first thing they see. -->
          <button type="button" class="play-hero" [class.wiggle]="wiggle()" (click)="playGames.emit()">
            <span class="ph-top">
              <span class="ph-icons" aria-hidden="true"><span>🃏</span><span>🍲</span><span>⭕</span></span>
              <span class="ph-kicker"><span class="dot" aria-hidden="true"></span>{{ waitMins() ? 'Food in about ' + waitMins() + ' min' : 'Your food is on its way' }}</span>
            </span>
            <strong class="ph-title">Waiting? Play a game!</strong>
            <span class="ph-bottom">
              <span class="ph-games">Menu memory · Catch · Tic-tac-toe</span>
              <span class="ph-go">Play now<dc-icon name="arrowRight" [size]="16" /></span>
            </span>
          </button>
        }
        <div class="services" role="group" aria-label="Ask the staff">
          <button type="button" class="call" [class.on]="callOpen()" [disabled]="busy() || has('waiter')" (click)="callOpen.set(!callOpen())"
                  [attr.aria-expanded]="callOpen()">
            <dc-icon name="concierge" [size]="22" />{{ has('waiter') ? (waiterCall()?.status === 'acknowledged' ? 'On the way' : 'Calling…') : 'Call waiter' }}</button>
          <button type="button" [disabled]="busy() || has('water')" (click)="ask('water')"><dc-icon name="water" [size]="22" />{{ has('water') ? 'Water coming' : 'Water' }}</button>
          <button type="button" class="bill" [disabled]="busy() || has('bill') || !orders().length" (click)="askBill()">
            <dc-icon name="receipt" [size]="22" />{{ has('bill') ? 'Bill requested' : 'Request bill' }}
          </button>
        </div>
        @if (callOpen() && !has('waiter')) {
          <section class="call-pick" aria-label="What do you need?">
            <p><strong>{{ waiterName() ? 'Call ' + waiterName() : 'Call a waiter' }}</strong> · what do you need?</p>
            <div class="reasons">
              @for (r of reasons; track r.text) {
                <button type="button" [disabled]="busy()" (click)="callWaiter(r.note)"><span aria-hidden="true">{{ r.emoji }}</span>{{ r.text }}</button>
              }
            </div>
          </section>
        }
        @if (waiterCall(); as c) {
          <div class="call-status" [class.coming]="c.status === 'acknowledged'" role="status" aria-live="polite">
            <span class="cs-dot" aria-hidden="true"></span>
            <span class="cs-text"><strong>{{ c.status === 'acknowledged' ? (c.comingName ?? 'A waiter') + ' is on the way' : 'Calling ' + (waiterName() ?? 'a waiter') + '…' }}</strong>
              @if (c.note) { <small>“{{ c.note }}”</small> }</span>
          </div>
        }
        @if (guest.canPlay() && !guest.activeOrders().length) {
          <button type="button" class="play-card" (click)="playGames.emit()">
            <span class="pc-ico" aria-hidden="true"><dc-icon name="game" [size]="22" /></span>
            <span><strong>Play a quick game</strong>
              <small>Menu memory · Catch · Tic-tac-toe</small></span>
            <dc-icon name="chevronRight" [size]="18" />
          </button>
        }
        <dc-whatsapp-optin class="wa-optin" [restaurant]="guest.menu()?.restaurant?.name ?? 'the restaurant'" />
      }
      @if (choosingSplit()) {
        <section class="split-choice" aria-label="How would you like to pay?">
          <h3>How would you like to pay?</h3>
          <button type="button" class="opt" [class.on]="splitPick() === 'one'" (click)="splitPick.set('one')">
            <dc-icon name="receipt" [size]="20" /><span><strong>One bill</strong><small>For the whole table</small></span></button>
          <div class="opt" [class.on]="splitPick() === 'equal'" (click)="splitPick.set('equal')" (keydown.enter)="splitPick.set('equal')" tabindex="0" role="button">
            <dc-icon name="users" [size]="20" /><span><strong>Split equally</strong><small>Everyone pays the same</small></span>
            <span class="people">
              <button type="button" aria-label="Fewer people" (click)="people.set(clamp(people() - 1)); splitPick.set('equal')" [disabled]="people() <= 2">−</button>
              <b>{{ people() }}</b>
              <button type="button" aria-label="More people" (click)="people.set(clamp(people() + 1)); splitPick.set('equal')" [disabled]="people() >= 20">+</button>
            </span>
          </div>
          <button type="button" class="opt" [class.on]="splitPick() === 'by_guest'" (click)="splitPick.set('by_guest')">
            <dc-icon name="user" [size]="20" /><span><strong>Each pays for their own</strong><small>By what each phone ordered; shared dishes split equally</small></span></button>
          <div class="row">
            <button type="button" class="ghost" (click)="choosingSplit.set(false)">Back</button>
            <button type="button" class="go" [disabled]="busy()" (click)="sendBillRequest()">Request bill</button>
          </div>
        </section>
      }
      @if (canRate()) {
        <button type="button" class="rate" (click)="rateVisit.emit()">
          @if (session()?.review; as r) {
            <span class="stars" aria-hidden="true">@for (n of [1, 2, 3, 4, 5]; track n) { <dc-icon name="star" [size]="16" [filled]="n <= r.rating" /> }</span>
            <span>Your rating · <u>change</u></span>
          } @else {
            <span class="stars" aria-hidden="true"><dc-icon name="star" [size]="18" [filled]="true" /></span>
            <span><strong>Rate your visit</strong> — it takes 10 seconds</span>
          }
        </button>
      }
      @if (error()) { <p class="error" role="alert">{{ error() }}</p> }

      <!-- Once the bill is asked for (or issued) it is what the guest wants to see first. -->
      @if (billFirst()) { <ng-container [ngTemplateOutlet]="billTpl" /> }

      @if (orders().length === 0) {
        <p class="none">No orders yet — browse the menu and add something you love.</p>
      }

      <ol class="orders">
        @for (o of orders(); track o.id) {
          <li class="order" [attr.data-status]="o.status">
            <div class="row">
              <strong>Order #{{ o.orderNumber }}</strong>
              <span class="time">{{ o.placedAt | date: 'shortTime' }}</span>
            </div>
            <p class="status">{{ label(o.status) }}</p>
            @if (o.status !== 'cancelled' && o.status !== 'served' && o.status !== 'completed' && o.readyBy) {
              <p class="eta">
                <dc-icon name="clock" [size]="14" />
                {{ o.serveTogether ? 'Arriving together' : 'Everything ready' }} by about {{ o.readyBy | date: 'shortTime' }}
                @if (minutesUntil(o.readyBy) > 0) { · {{ minutesUntil(o.readyBy) }} min }
                @if ((o.itemsServed ?? 0) > 0) { · {{ o.itemsServed }} of {{ o.itemsTotal }} served }
              </p>
            }
            @if (o.status !== 'cancelled') {
              <div class="progress" [style.--p]="progress(o)" aria-hidden="true">
                @for (s of steps; track s; let i = $index) {
                  <span [class.done]="i <= stepIndex(o)" [class.now]="i === stepIndex(o)">{{ s }}</span>
                }
              </div>
            } @else if (o.cancelReason) {
              <p class="reason">{{ o.cancelReason }}</p>
            }
            <ul class="items">
              @for (it of o.items; track it.id) {
                <li [attr.data-s]="it.status">
                  <span class="dish">
                    <span class="name">{{ it.quantity }}× {{ it.name }}@if (it.variantName) { · {{ it.variantName }} }</span>
                    @if (it.status && o.status !== 'cancelled') { <span class="state"><span class="dot" aria-hidden="true"></span>{{ itemLabel(it, o) }}</span> }
                  </span>
                  <span>{{ minor(it.lineTotal) | money: currency() : locale() }}</span>
                </li>
              }
            </ul>
            @if (o.status === 'pending' || o.status === 'awaiting_confirmation') {
              <button type="button" class="cancel" [disabled]="busy()" (click)="cancel(o)">Cancel this order</button>
            }
          </li>
        }
      </ol>

      @if (!billFirst()) { <ng-container [ngTemplateOutlet]="billTpl" /> }

      <ng-template #billTpl>
        @if (!breakdown() && has('bill')) {
          <section class="bill-box preparing" aria-live="polite">
            <span class="prep-spin" aria-hidden="true"></span>
            <div>
              <h3>Preparing your bill…</h3>
              <p>{{ waitingConfirm() ? 'A waiter will confirm your latest order first, then your bill appears here.' : 'Your order changed, so the bill is being updated.' }}</p>
              @if (!waitingConfirm()) {
                <button type="button" class="refresh" [disabled]="busy()" (click)="refreshBill()">Get my updated bill</button>
              }
            </div>
          </section>
        }
        @if (breakdown(); as v) {
          <section class="bill-box" [class.paid]="session()?.bill?.status === 'paid'" aria-label="Your bill">
            <div class="bill-head">
              <h3>Bill {{ session()!.bill!.billNumber }}</h3>
              <span class="tag">{{ session()!.bill!.status === 'paid' ? 'Paid ✓' : 'Final bill' }}</span>
            </div>
            <ul class="lines">
              @for (l of v.items; track $index) {
                <li><span>{{ l.quantity }}× {{ l.description }}</span><span>{{ minor(l.lineTotal) | money: currency() : locale() }}</span></li>
              }
            </ul>
            <div class="sum"><span>Subtotal</span><span>{{ minor(v.subtotal) | money: currency() : locale() }}</span></div>
            @for (c of v.charges; track $index) {
              <div class="sum" [class.incl]="c.included"><span>{{ c.name }} {{ rate(c.rate) }}%{{ c.included ? ' (incl.)' : '' }}</span><span>{{ minor(c.amount) | money: currency() : locale() }}</span></div>
            }
            <div class="sum total"><span>Total</span><strong>{{ minor(v.total) | money: currency() : locale() }}</strong></div>
            @if (session()?.bill?.parts?.length) {
              <div class="shares" aria-label="Split">
                <p class="shares-title">{{ session()!.bill!.splitMode === 'equal' ? 'Split equally' : session()!.bill!.splitMode === 'by_guest' ? 'Each pays for their own' : 'Split' }}</p>
                @for (p of session()!.bill!.parts!; track p.no) {
                  <div class="share" [class.mine]="p.mine" [class.paid]="p.status === 'paid'">
                    <span>{{ p.mine ? 'Your share' : p.label }}@if (p.status === 'paid') { <small> · paid</small> }</span>
                    <strong>{{ minor(p.amount) | money: currency() : locale() }}</strong>
                    @if (p.mine && p.items.length) { <small class="share-items">{{ shareItems(p) }}</small> }
                  </div>
                }
              </div>
            } @else if (session()?.split?.preference; as pref) {
              <p class="shares-title pending">{{ pref.mode === 'equal' ? 'You asked to split equally between ' + pref.parts + ' — about ' + (perPerson(v.total, pref.parts) | money: currency() : locale()) + ' each' : 'You asked for each to pay for their own' }}</p>
            }
            @if (session()?.bill; as b) {
              @if (minor(b.paid) > 0 && b.status !== 'paid') {
                <div class="sum"><span>Paid</span><span>{{ minor(b.paid) | money: currency() : locale() }}</span></div>
                <div class="sum due"><span>Left to pay</span><strong>{{ minor(b.remaining) | money: currency() : locale() }}</strong></div>
              }
              @if (b.taxRegistration) { <p class="reg">{{ b.taxRegistration }}</p> }
            }
            <p>{{ billNote() }}</p>
            @if (claimNote(); as n) { <p class="claim-note" [attr.data-tone]="n.tone" role="status">{{ n.text }}</p> }
            @if (canPayOnline()) {
              <button type="button" class="pay-online" (click)="payOnline.emit()"><dc-icon name="qr" [size]="18" />{{ pendingClaim() ? 'Payment being checked' : 'Pay online' }}</button>
            }
            <div class="bill-actions">
              <button type="button" class="dl" [disabled]="making()" (click)="download()">
                <dc-icon name="download" [size]="18" />{{ making() ? 'Preparing…' : session()!.bill!.status === 'paid' ? 'Download receipt' : 'Download PDF' }}
              </button>
              @if (canShare) {
                <button type="button" class="share" [disabled]="making()" (click)="share()" aria-label="Share the bill"><dc-icon name="send" [size]="18" /></button>
              }
            </div>
          </section>
        }
      </ng-template>
    </dc-sheet>
  `,
  styleUrl: './orders-sheet.component.scss',
})
export class OrdersSheetComponent {
  readonly open = input(false);
  readonly currency = input.required<string>();
  readonly locale = input('en');
  readonly closed = output<void>();
  /** The guest wants to rate the visit. */
  readonly rateVisit = output<void>();
  readonly playGames = output<void>();
  /** Open the scan-to-pay sheet. */
  readonly payOnline = output<void>();
  /** Rating is offered once something was ordered. */
  protected readonly canRate = computed(() => this.guest.mode() !== 'demo' && (this.session()?.orders ?? []).some((o) => o.status !== 'cancelled'));

  protected readonly guest = inject(GuestStore);
  protected readonly steps = STEPS;
  protected readonly minor = toMinor;
  /** Re-evaluated every 20 s so "about N min" counts down while the sheet is open. */
  private readonly now = signal(Date.now());

  /** A short wiggle of the game invitation each time the sheet opens. */
  protected readonly wiggle = signal(false);
  /** Minutes until the first of the guest's dishes should be ready (0 = any moment). */
  protected readonly waitMins = computed(() => {
    const mins = this.guest.activeOrders().map((o) => this.minutesUntil(o.readyBy)).filter((m) => m > 0);
    return mins.length ? Math.min(...mins) : 0;
  });

  constructor() {
    const t = setInterval(() => this.now.set(Date.now()), 20_000);
    let w: ReturnType<typeof setTimeout> | undefined;
    effect(() => {
      const open = this.open();
      untracked(() => {
        clearTimeout(w);
        this.wiggle.set(false);
        if (open) w = setTimeout(() => this.wiggle.set(true), 450);
      });
    });
    inject(DestroyRef).onDestroy(() => {
      clearInterval(t);
      clearTimeout(w);
    });
  }

  protected minutesUntil(iso: string | null | undefined) {
    return iso ? Math.max(0, Math.ceil((new Date(iso).getTime() - this.now()) / 60_000)) : 0;
  }

  /** One line per dish: where it is and when to expect it. */
  protected itemLabel(it: GuestOrderItem, o: GuestOrder) {
    const mins = this.minutesUntil(it.readyBy);
    switch (it.status) {
      case 'served': return 'Served';
      case 'ready': return o.serveTogether ? 'Ready · coming with the rest' : 'Ready · on its way to you';
      case 'preparing': return mins > 0 ? `Cooking · about ${mins} min` : 'Almost ready';
      case 'cancelled': return 'Cancelled';
      default: {
        const start = this.minutesUntil(it.fireAt);
        if (o.status === 'awaiting_confirmation') return 'Waiting for the waiter to confirm';
        if (start > 0) return `Starts in ${start} min · ready with the rest`;
        return mins > 0 ? `In the queue · ready in about ${mins} min` : 'In the queue';
      }
    }
  }
  protected readonly busy = signal(false);
  protected readonly error = signal('');

  protected readonly session = this.guest.session;
  protected readonly ended = this.guest.sessionEnded;
  protected readonly orders = computed<GuestOrder[]>(() => this.session()?.orders ?? []);

  /** The issued bill, or the server's live preview until then. */
  /** Only the final bill is shown, and only once the guest asked for it (or the cashier issued it). */
  protected readonly breakdown = computed(() => this.session()?.bill ?? null);
  protected readonly waitingConfirm = computed(() => this.orders().some((o) => o.status === 'awaiting_confirmation'));
  protected readonly making = signal(false);
  protected readonly canShare = typeof navigator !== 'undefined' && !!navigator.canShare
    && navigator.canShare({ files: [new File([''], 'bill.pdf', { type: 'application/pdf' })] });
  protected readonly billFirst = computed(() => !!this.session()?.bill || this.has('bill'));
  /** Scan to pay: this table allows it, there is a bill and something is left to pay. */
  protected readonly canPayOnline = computed(() => {
    const s = this.session();
    return !!s?.onlinePay?.allowed && !!s.bill && s.bill.status === 'open';
  });
  protected readonly pendingClaim = computed(() => this.session()?.onlinePay?.claims.find((c) => c.status === 'pending') ?? null);
  protected readonly claimNote = computed(() => {
    const c = this.session()?.onlinePay?.claims[0];
    if (!c || this.session()?.bill?.status === 'paid') return null;
    if (c.status === 'pending') return { tone: 'wait', text: `Your ${c.optionLabel} payment is being checked by the restaurant.` };
    if (c.status === 'rejected') return { tone: 'bad', text: `Your ${c.optionLabel} payment was not confirmed: ${c.rejectReason}` };
    return null;
  });
  protected readonly billNote = computed(() => {
    const b = this.session()?.bill;
    if (b?.status === 'paid') return 'Paid — thank you!';
    if (b && this.canPayOnline()) return 'Pay online here, or at the counter, or ask your waiter.';
    if (b) return 'Please pay at the counter or ask your waiter.';
    return '';
  });
  protected rate(r: string) {
    return r.includes('.') ? r.replace(/\.?0+$/, '') : r;
  }

  protected has(kind: string) {
    return this.session()?.openRequests.some((r) => r.kind === kind) ?? false;
  }
  protected label(status: string) {
    return LABEL[status] ?? status;
  }
  protected stepIndex(o: GuestOrder) {
    return STEP_INDEX[o.status] ?? 0;
  }
  protected progress(o: GuestOrder) {
    return `${(this.stepIndex(o) / (STEPS.length - 1)) * 100}%`;
  }

  // Split bills (only on tables that allow it)
  protected readonly choosingSplit = signal(false);
  protected readonly splitPick = signal<'one' | 'equal' | 'by_guest'>('one');
  protected readonly people = signal(2);
  protected clamp(n: number) {
    return Math.min(20, Math.max(2, n));
  }
  protected perPerson(total: string, n: number) {
    return Math.ceil(toMinor(total) / n);
  }
  protected shareItems(p: { items: { name: string; quantity: number }[] }) {
    return p.items.map((i) => `${i.quantity}× ${i.name}`).join(', ');
  }

  protected askBill() {
    const split = this.session()?.split;
    if (this.guest.mode() === 'demo') return;
    if (!split?.allowed) {
      void this.run(() => this.guest.requestBill(null));
      return;
    }
    this.people.set(this.clamp(Math.max(split.phones, 2)));
    this.splitPick.set('one');
    this.choosingSplit.set(true);
  }

  protected async sendBillRequest() {
    const pick = this.splitPick();
    const split = pick === 'equal' ? { mode: 'equal' as const, parts: this.people() } : pick === 'by_guest' ? { mode: 'by_guest' as const } : null;
    await this.run(() => this.guest.requestBill(split));
    this.choosingSplit.set(false);
  }

  protected readonly callOpen = signal(false);
  /** Reasons a guest can tap (the waiter sees the text). */
  protected readonly reasons = [
    { emoji: '📖', text: 'Help with the menu', note: 'Help with the menu' },
    { emoji: '✍️', text: 'Ready to order', note: 'Ready to order' },
    { emoji: '🍴', text: 'Napkins or cutlery', note: 'Napkins or cutlery' },
    { emoji: '⚠️', text: 'Something is wrong', note: 'Something is wrong' },
    { emoji: '👋', text: 'Just come over', note: null },
  ];
  protected readonly waiterName = computed(() => this.session()?.waiter?.name ?? null);
  protected readonly waiterCall = computed(() => this.session()?.openRequests.find((r) => r.kind === 'waiter') ?? null);

  protected async callWaiter(note: string | null) {
    if (this.guest.mode() === 'demo') return;
    await this.run(() => this.guest.request('waiter', note));
    this.callOpen.set(false);
  }

  protected async ask(kind: 'waiter' | 'water' | 'bill') {
    if (this.guest.mode() === 'demo') return;
    await this.run(() => this.guest.request(kind));
  }

  protected async cancel(o: GuestOrder) {
    await this.run(() => this.guest.cancelOrder(o.id));
  }

  /** Ask again after the order changed: issues the updated final bill. */
  protected refreshBill() {
    void this.run(() => this.guest.requestBill(this.session()?.split?.preference ?? null));
  }

  private printable(): PrintableBill | null {
    const s = this.session();
    const b = s?.bill;
    const m = this.guest.menu();
    if (!s || !b) return null;
    return {
      restaurant: m?.restaurant.name ?? 'Restaurant', branch: m?.table.branchName ?? '', table: `Table ${s.tableLabel}`,
      billNumber: b.billNumber, createdAt: b.createdAt, status: b.status,
      currency: this.currency(), locale: this.locale(), items: b.items, subtotal: b.subtotal, charges: b.charges,
      total: b.total, paid: b.paid, remaining: b.remaining, taxRegistration: b.taxRegistration,
      parts: b.parts?.map((p) => ({ label: p.label, amount: p.amount, status: p.status, mine: p.mine })), splitMode: b.splitMode,
    };
  }

  protected async download() {
    const data = this.printable();
    if (!data) return;
    this.making.set(true);
    try {
      saveFile(await billPdf(data));
    } catch {
      this.error.set('Could not create the PDF on this device.');
    } finally {
      this.making.set(false);
    }
  }

  protected async share() {
    const data = this.printable();
    if (!data) return;
    this.making.set(true);
    try {
      const file = await billPdf(data);
      await navigator.share({ files: [file], title: `Bill ${data.billNumber}`, text: `${data.restaurant} — bill ${data.billNumber}` });
    } catch {
      /* cancelled by the guest */
    } finally {
      this.making.set(false);
    }
  }

  private async run(fn: () => Promise<unknown>) {
    this.busy.set(true);
    this.error.set('');
    try {
      await fn();
    } catch (err) {
      this.error.set(errorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }
}
