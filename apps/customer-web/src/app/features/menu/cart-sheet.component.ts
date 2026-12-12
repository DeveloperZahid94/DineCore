import { ChangeDetectionStrategy, Component, effect, inject, input, output, signal } from '@angular/core';
import { IconComponent, MoneyPipe, SheetComponent } from '@dinecore/ui';
import { errorMessage, newIdempotencyKey } from '@dinecore/web-core';
import { CartStore, type CartLine } from '../../state/cart.store';
import { GuestStore } from '../../state/guest.store';

@Component({
  selector: 'dc-cart-sheet',
  imports: [SheetComponent, MoneyPipe, IconComponent],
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

          <label class="order-note">
            <span>Note for the kitchen</span>
            <textarea rows="2" maxlength="300" placeholder="e.g. we are celebrating a birthday" [value]="note()" (input)="note.set($any($event.target).value)"></textarea>
          </label>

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

  protected readonly cart = inject(CartStore);
  private readonly guest = inject(GuestStore);
  protected readonly demo = () => this.guest.mode() === 'demo';
  protected readonly placed = signal<{ orderNumber: number; status: string } | null>(null);
  protected readonly sending = signal(false);
  protected readonly error = signal('');
  protected readonly note = signal('');

  /** One idempotency key per order attempt; changing the cart starts a new attempt. */
  private attemptKey: string | null = null;

  constructor() {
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
        },
        key,
      );
      this.placed.set({ orderNumber: res.orderNumber, status: res.status });
      this.cart.clear();
      this.note.set('');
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
