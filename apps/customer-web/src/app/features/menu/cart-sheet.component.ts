import { ChangeDetectionStrategy, Component, computed, effect, inject, input, output, signal } from '@angular/core';
import type { GuestSuggestion, PublicMenu, PublicMenuItem } from '@dinecore/contracts';
import { toMinor } from '@dinecore/domain';
import { IconComponent, MoneyPipe, SheetComponent } from '@dinecore/ui';
import { errorMessage, newIdempotencyKey } from '@dinecore/web-core';
import { CartStore, type CartLine } from '../../state/cart.store';
import { GuestStore } from '../../state/guest.store';
import { MenuFilters, matchesFilters } from './menu-filters';
import { buildUpsells, isQuickAdd, type Upsell } from './upsell';
import { WhatsAppOptInComponent } from './whatsapp-optin.component';

@Component({
  selector: 'dc-cart-sheet',
  imports: [SheetComponent, MoneyPipe, IconComponent, WhatsAppOptInComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dc-sheet [open]="open()" label="Your order" (closed)="close()">
      @if (!placed()) {
        <header class="head">
          <h2>Your order</h2>
          <p>{{ tableLabel() }}</p>
        </header>

        @if (cart.lines().length === 0) {
          <div class="empty">
            <span class="empty-ico" aria-hidden="true"><dc-icon name="utensils" [size]="34" /></span>
            <p>Your order is empty. Add something delicious!</p>
          </div>
        } @else {
          <ul class="lines">
            @for (l of cart.lines(); track l.key) {
              <li class="line">
                @if (l.imageUrl) { <img [src]="l.imageUrl" alt="" /> }
                <div class="info">
                  <strong>{{ l.name }}</strong>
                  @if (l.variantName || l.addOnNames.length) { <span class="mods">{{ modifiers(l) }}</span> }
                  @if (l.note) { <span class="note">“{{ l.note }}”</span> }
                  <span class="price">{{ l.unitMinor * l.quantity | money: currency() : locale() }}</span>
                </div>
                <div class="qty" role="group" [attr.aria-label]="'Quantity of ' + l.name">
                  <button type="button" (click)="cart.setQuantity(l.key, l.quantity - 1)"
                          [attr.aria-label]="l.quantity === 1 ? 'Remove ' + l.name : 'Decrease'"><dc-icon [name]="l.quantity === 1 ? 'trash' : 'minus'" [size]="16" /></button>
                  <output>{{ l.quantity }}</output>
                  <button type="button" (click)="cart.setQuantity(l.key, l.quantity + 1)" aria-label="Increase"><dc-icon name="plus" [size]="16" /></button>
                </div>
              </li>
            }
          </ul>

          <!-- Smart upselling: based on what is in the cart -->
          @if (upsells().length) {
            <section class="upsell" aria-labelledby="upsell-title">
              <h3 id="upsell-title"><dc-icon name="sparkles" [size]="16" />Complete your meal</h3>
              <ul>
                @for (u of upsells(); track u.kind + u.item.id + (u.kind === 'addon' ? u.optionId : '')) {
                  <li class="up">
                    @if (u.kind === 'dish' && u.item.imageUrl) { <img [src]="u.item.imageUrl" alt="" /> }
                    @else { <span class="up-ico" aria-hidden="true"><dc-icon [name]="u.kind === 'addon' ? 'plus' : 'utensils'" [size]="18" /></span> }
                    <div class="up-info">
                      <strong>{{ u.kind === 'addon' ? u.optionName : u.item.name }}</strong>
                      <span>{{ u.reason }}</span>
                    </div>
                    <span class="up-price">+{{ upsellPrice(u) | money: currency() : locale() }}</span>
                    <button type="button" class="up-add" (click)="takeUpsell(u)" [attr.aria-label]="'Add ' + (u.kind === 'addon' ? u.optionName : u.item.name)">
                      <dc-icon name="plus" [size]="18" />
                    </button>
                  </li>
                }
              </ul>
            </section>
          }

          <label class="order-note">
            <span>Note for the kitchen</span>
            <textarea rows="2" maxlength="300" placeholder="e.g. we are celebrating a birthday" [value]="note()" (input)="note.set($any($event.target).value)"></textarea>
          </label>

          @if (cart.count() > 1) {
            <label class="together">
              <input type="checkbox" [checked]="serveTogether()" (change)="serveTogether.set($any($event.target).checked)" />
              <span>
                <strong>Bring everything together</strong>
                <small>{{ serveTogether()
                  ? 'The kitchen will time your dishes so they all arrive at once.'
                  : 'Each dish is brought to you as soon as it is ready.' }}</small>
              </span>
            </label>
          }

          <div class="summary">
            <div><span>Subtotal</span><strong>{{ cart.totalMinor() | money: currency() : locale() }}</strong></div>
            <p>Prices are confirmed by the restaurant. Taxes and service are added on your bill.</p>
          </div>

          @if (error()) { <p class="error" role="alert">{{ error() }}</p> }

          <footer class="actions">
            <button type="button" class="cta" [disabled]="sending()" (click)="place()">
              {{ sending() ? 'Sending…' : 'Send to kitchen →' }}
            </button>
          </footer>
        }
      } @else {
        <section class="placed" aria-live="polite">
          <div class="burst" aria-hidden="true"><dc-icon name="check" [size]="40" [stroke]="2.6" /></div>
          <h2>Order #{{ placed()!.orderNumber }} sent!</h2>
          @if (placed()!.status === 'awaiting_confirmation') {
            <p>A waiter will confirm your first order in a moment, then it goes straight to the kitchen.</p>
          } @else {
            <p>The kitchen has your order. Follow it live in “My orders”.</p>
          }
          @if (demo()) { <p class="demo">Demo mode — nothing was sent to a real kitchen.</p> }
          @else {
            <!-- The moment guests care most: offer "tell me when it's ready" on WhatsApp (only if the restaurant turned it on). -->
            <dc-whatsapp-optin class="wa" [restaurant]="guest.menu()?.restaurant?.name ?? 'the restaurant'" />
          }
          <button type="button" class="cta" (click)="trackOrders()">Track my order</button>
          <button type="button" class="cta ghost" (click)="close()">Back to menu</button>
        </section>
      }
    </dc-sheet>
  `,
  styleUrl: './cart-sheet.component.scss',
})
export class CartSheetComponent {
  readonly open = input(false);
  readonly currency = input.required<string>();
  readonly locale = input('en');
  readonly tableLabel = input('');
  readonly closed = output<void>();
  readonly ordersRequested = output<void>();
  readonly menu = input<PublicMenu | null>(null);
  /** A suggested dish needs choices (size, required options): open its sheet. */
  readonly openItem = output<PublicMenuItem>();

  protected readonly cart = inject(CartStore);
  protected readonly guest = inject(GuestStore);
  protected readonly demo = () => this.guest.mode() === 'demo';
  protected readonly placed = signal<{ orderNumber: number; status: string } | null>(null);
  protected readonly sending = signal(false);
  protected readonly error = signal('');
  protected readonly note = signal('');
  /** Optional, off by default: each dish comes as soon as it is ready. */
  protected readonly serveTogether = signal(false);

  private readonly filters = inject(MenuFilters);
  private readonly together = signal<GuestSuggestion[]>([]);
  protected readonly upsells = computed(() => {
    const menu = this.menu();
    if (!menu) return [];
    const diet = this.filters.diet();
    const avoid = this.filters.avoid();
    return buildUpsells(menu, this.cart.lines(), this.together(), (i) => matchesFilters(i, diet, avoid));
  });

  protected upsellPrice(u: Upsell) {
    return toMinor(u.kind === 'addon' ? u.optionPrice : (u.item.variants[0]?.price ?? u.item.basePrice));
  }

  protected takeUpsell(u: Upsell) {
    if (u.kind === 'addon') {
      this.cart.addOption(u.lineKey, u.item, u.optionId);
    } else if (isQuickAdd(u.item)) {
      this.cart.add(u.item, { variantId: u.item.variants[0]?.id ?? null, addOnIds: [], note: '', quantity: 1 });
    } else {
      this.openItem.emit(u.item);
    }
  }

  /** One idempotency key per order attempt; changing the cart starts a new attempt. */
  private attemptKey: string | null = null;

  constructor() {
    let timer: ReturnType<typeof setTimeout> | undefined;
    effect(() => {
      const ids = this.open() ? [...new Set(this.cart.lines().map((l) => l.itemId))].sort() : [];
      clearTimeout(timer);
      if (ids.length === 0) return this.together.set([]);
      timer = setTimeout(() => {
        this.guest.suggestions(ids).then((s) => this.together.set(s), () => this.together.set([]));
      }, 350);
    });
    effect(() => {
      this.cart.lines();
      this.attemptKey = null;
    });
  }

  protected modifiers(l: CartLine): string {
    return [l.variantName, ...l.addOnNames].filter((x): x is string => !!x).join(' · ');
  }

  protected async place() {
    this.error.set('');
    if (this.demo()) {
      this.placed.set({ orderNumber: 1 + Math.floor(Math.random() * 40), status: 'pending' });
      this.cart.clear();
      return;
    }
    this.sending.set(true);
    let key: string | null = null;
    try {
      key = this.attemptKey ??= newIdempotencyKey();
      const res = await this.guest.placeOrder(
        {
          items: this.cart.lines().map((l) => ({
            menuItemId: l.itemId,
            variantId: l.variantId,
            optionIds: l.addOnIds,
            quantity: l.quantity,
            note: l.note || null,
          })),
          note: this.note().trim() || null,
          serveTogether: this.serveTogether(),
        },
        key,
      );
      this.placed.set({ orderNumber: res.orderNumber, status: res.status });
      this.cart.clear();
      this.note.set('');
      this.serveTogether.set(false);
    } catch (err) {
      this.error.set(errorMessage(err, 'We could not send your order. Please try again.'));
      if (key) this.attemptKey = key; // retrying the same cart reuses the key: never a double order
    } finally {
      this.sending.set(false);
    }
  }

  protected trackOrders() {
    this.placed.set(null);
    this.ordersRequested.emit();
  }

  protected close() {
    this.placed.set(null);
    this.error.set('');
    this.closed.emit();
  }
}
