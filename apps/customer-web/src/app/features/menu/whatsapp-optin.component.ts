import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';
import { toE164 } from '@dinecore/domain';
import { IconComponent } from '@dinecore/ui';
import { errorMessage } from '@dinecore/web-core';
import { GuestStore, type GuestWhatsApp } from '../../state/guest.store';

/**
 * "Get updates on WhatsApp": a clear, unticked consent box. Nothing is sent
 * unless the guest ticks it, and the exact sentence they agreed to is stored.
 */
@Component({
  selector: 'dc-whatsapp-optin',
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (wa(); as w) {
      @if (w.phoneHint) {
        <div class="wa on" role="status">
          <span class="ico" aria-hidden="true"><dc-icon name="send" [size]="18" /></span>
          <p><strong>WhatsApp updates on</strong><span>Order updates and your receipt go to {{ w.phoneHint }}.</span></p>
          <button type="button" class="link" [disabled]="busy()" (click)="stop()">Stop</button>
        </div>
      } @else if (!open()) {
        <button type="button" class="wa cta" (click)="open.set(true)">
          <span class="ico" aria-hidden="true"><dc-icon name="send" [size]="18" /></span>
          <p><strong>Get updates on WhatsApp</strong><span>When your food is ready, plus your receipt. Optional.</span></p>
          <dc-icon name="chevronRight" [size]="18" />
        </button>
      } @else {
        <form class="wa form" (submit)="$event.preventDefault(); submit()">
          <label class="field"><span>Your WhatsApp number</span>
            <input type="tel" inputmode="tel" autocomplete="tel" [value]="phone()" (input)="phone.set($any($event.target).value)"
                   placeholder="0300 1234567" maxlength="24" aria-describedby="wa-hint" /></label>
          <label class="consent"><input type="checkbox" [checked]="agreed()" (change)="agreed.set($any($event.target).checked)" />
            <span>{{ wording() }}</span></label>
          <p id="wa-hint" class="hint">Only for this visit's orders and receipt — no marketing. Every message has a link to stop.</p>
          @if (error()) { <p class="err" role="alert">{{ error() }}</p> }
          <div class="row">
            <button type="button" class="ghost" (click)="open.set(false)">Not now</button>
            <button type="submit" class="go" [disabled]="busy() || !agreed() || !phone().trim()">Turn on updates</button>
          </div>
        </form>
      }
    }
  `,
  styles: `
    :host { display: block; }
    .wa { display: flex; align-items: center; gap: 12px; width: 100%; padding: 14px 16px; border-radius: 18px; text-align: left; color: inherit;
      border: 1px solid color-mix(in oklab, var(--dc-success) 30%, var(--dc-border));
      background: radial-gradient(240px 100px at 0% 0%, color-mix(in oklab, var(--dc-success) 16%, transparent), transparent 70%), var(--dc-glass); }
    .cta { cursor: pointer; min-height: 64px; }
    .ico { display: grid; place-items: center; flex: none; width: 38px; height: 38px; border-radius: 12px; color: var(--dc-success);
      background: color-mix(in oklab, var(--dc-success) 14%, transparent); }
    p { display: flex; flex-direction: column; gap: 2px; flex: 1; margin: 0; }
    p span, .hint { font-size: var(--dc-text-xs); color: var(--dc-text-muted); }
    .form { flex-direction: column; align-items: stretch; gap: 12px; }
    .field { display: flex; flex-direction: column; gap: 6px; font-size: var(--dc-text-xs); font-weight: 800; color: var(--dc-text-muted); }
    .field input { min-height: 48px; padding: 0 14px; border-radius: 14px; border: 1px solid var(--dc-border); background: var(--dc-surface); color: var(--dc-text); font: inherit; font-size: 1rem; }
    .consent { display: flex; gap: 10px; align-items: flex-start; font-size: var(--dc-text-sm); line-height: 1.4; min-height: 44px;
      input { width: 22px; height: 22px; flex: none; margin-top: 1px; accent-color: var(--dc-success); } }
    .err { color: var(--dc-danger); font-size: var(--dc-text-sm); }
    .row { display: flex; gap: 8px; }
    .row button { flex: 1; min-height: 48px; border-radius: 999px; font-weight: 800; border: 1px solid var(--dc-border); background: none; color: inherit; }
    .row .go { flex: 2; border: 0; background: var(--dc-success); color: var(--dc-brand-ink); }
    .row .go:disabled { opacity: 0.5; }
    .link { min-height: 44px; padding: 0 12px; border: 0; background: none; color: var(--dc-text-muted); text-decoration: underline; font-weight: 700; }
  `,
})
export class WhatsAppOptInComponent {
  private readonly guest = inject(GuestStore);
  readonly restaurant = input('the restaurant');

  protected readonly wa = computed<GuestWhatsApp | null>(() => {
    const w = this.guest.session()?.whatsapp;
    return w?.enabled ? w : null;
  });
  protected readonly open = signal(false);
  protected readonly phone = signal('');
  protected readonly agreed = signal(false); // never pre-ticked
  protected readonly busy = signal(false);
  protected readonly error = signal('');
  protected readonly wording = computed(() => `I agree to receive order updates and my receipt from ${this.restaurant()} on WhatsApp for this visit.`);

  protected async submit() {
    const w = this.wa();
    const e164 = toE164(this.phone(), w?.defaultCountryCode ?? '92');
    if (!e164) {
      this.error.set('Please enter a valid number, e.g. 0300 1234567 or +92 300 1234567.');
      return;
    }
    if (!this.agreed()) return;
    this.busy.set(true);
    this.error.set('');
    try {
      await this.guest.whatsappOptIn(e164, this.wording());
      this.open.set(false);
      this.phone.set('');
      this.agreed.set(false);
    } catch (err) {
      this.error.set(errorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }

  protected async stop() {
    this.busy.set(true);
    try {
      await this.guest.whatsappOptOut();
    } catch (err) {
      this.error.set(errorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }
}
