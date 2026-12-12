import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { toMinor } from '@dinecore/domain';
import { IconComponent, MoneyPipe, SheetComponent } from '@dinecore/ui';
import { errorMessage } from '@dinecore/web-core';
import { GuestStore, type GuestOrder } from '../../state/guest.store';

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
  imports: [SheetComponent, MoneyPipe, DatePipe, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dc-sheet [open]="open()" label="My orders" (closed)="closed.emit()">
      <header class="head">
        <h2>{{ ended() ? 'Thank you!' : 'My orders' }}</h2>
        <p>Table {{ session()?.tableLabel }} · <span class="live" [class.on]="guest.connected()">{{ guest.connected() ? 'live' : 'reconnecting…' }}</span></p>
      </header>

      @if (ended()) {
        <div class="thanks">
          <span class="thanks-ico" aria-hidden="true"><dc-icon name="star" [size]="34" /></span>
          <p>Your table is closed. We hope to see you again soon!</p>
        </div>
      } @else {
        <div class="services" role="group" aria-label="Ask the staff">
          <button type="button" [disabled]="busy() || has('waiter')" (click)="ask('waiter')"><dc-icon name="concierge" [size]="22" />{{ has('waiter') ? 'Waiter coming' : 'Call waiter' }}</button>
          <button type="button" [disabled]="busy() || has('water')" (click)="ask('water')"><dc-icon name="water" [size]="22" />{{ has('water') ? 'Water coming' : 'Water' }}</button>
          <button type="button" class="bill" [disabled]="busy() || has('bill') || !orders().length" (click)="ask('bill')">
            <dc-icon name="receipt" [size]="22" />{{ has('bill') ? 'Bill requested' : 'Request bill' }}
          </button>
        </div>
      }
      @if (error()) { <p class="error" role="alert">{{ error() }}</p> }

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
                <li>
                  <span>{{ it.quantity }}× {{ it.name }}@if (it.variantName) { · {{ it.variantName }} }</span>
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

      @if (session()?.bill; as b) {
        <section class="bill-box" aria-label="Your bill">
          <h3>Bill {{ b.billNumber }}</h3>
          <div><span>Subtotal</span><span>{{ minor(b.subtotal) | money: currency() : locale() }}</span></div>
          @if (minor(b.serviceCharge) > 0) { <div><span>Service</span><span>{{ minor(b.serviceCharge) | money: currency() : locale() }}</span></div> }
          @if (minor(b.tax) > 0) { <div><span>Tax</span><span>{{ minor(b.tax) | money: currency() : locale() }}</span></div> }
          <div class="total"><span>Total</span><strong>{{ minor(b.total) | money: currency() : locale() }}</strong></div>
          <p>{{ b.status === 'paid' ? 'Paid — thank you!' : 'Please pay at the counter or ask your waiter.' }}</p>
        </section>
      } @else if (subtotal() > 0) {
        <p class="running">Running total: <strong>{{ subtotal() | money: currency() : locale() }}</strong> (before tax & service)</p>
      }
    </dc-sheet>
  `,
  styleUrl: './orders-sheet.component.scss',
})
export class OrdersSheetComponent {
  readonly open = input(false);
  readonly currency = input.required<string>();
  readonly locale = input('en');
  readonly closed = output<void>();

  protected readonly guest = inject(GuestStore);
  protected readonly steps = STEPS;
  protected readonly minor = toMinor;
  protected readonly busy = signal(false);
  protected readonly error = signal('');

  protected readonly session = this.guest.session;
  protected readonly ended = this.guest.sessionEnded;
  protected readonly orders = computed<GuestOrder[]>(() => this.session()?.orders ?? []);
  protected readonly subtotal = computed(() =>
    this.orders().filter((o) => o.status !== 'cancelled').reduce((s, o) => s + toMinor(o.subtotal), 0),
  );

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

  protected async ask(kind: 'waiter' | 'water' | 'bill') {
    if (this.guest.mode() === 'demo') return;
    await this.run(() => this.guest.request(kind));
  }

  protected async cancel(o: GuestOrder) {
    await this.run(() => this.guest.cancelOrder(o.id));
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
