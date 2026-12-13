import { ChangeDetectionStrategy, Component, OnInit, inject, input, signal } from '@angular/core';
import { IconComponent } from '@dinecore/ui';
import { errorMessage } from '@dinecore/web-core';
import { GuestStore } from '../../state/guest.store';

/**
 * Opened from "Stop these messages" in a WhatsApp message. Opening the link
 * changes nothing (WhatsApp fetches links for previews); the guest confirms.
 */
@Component({
  selector: 'dc-whatsapp-stop',
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <main class="wrap">
      <section class="card">
        <span class="ico" aria-hidden="true"><dc-icon [name]="done() ? 'checkCircle' : 'bellOff'" [size]="30" /></span>
        @if (error()) {
          <h1>Link not valid</h1>
          <p>{{ error() }}</p>
        } @else if (!info()) {
          <p>Loading…</p>
        } @else if (done() || !info()!.optedIn) {
          <h1>You're unsubscribed</h1>
          <p>{{ info()!.restaurant }} won't send WhatsApp messages to {{ info()!.phoneHint }} any more.
            You can turn updates on again from the menu on your next visit.</p>
        } @else {
          <h1>Stop WhatsApp messages?</h1>
          <p>{{ info()!.restaurant }} sends order updates, receipts and booking confirmations to {{ info()!.phoneHint }}.</p>
          <button type="button" [disabled]="busy()" (click)="stop()">{{ busy() ? 'Stopping…' : 'Stop all messages' }}</button>
        }
      </section>
    </main>
  `,
  styles: `
    .wrap { min-height: 100dvh; display: grid; place-items: center; padding: 24px; }
    .card { max-width: 420px; width: 100%; display: flex; flex-direction: column; align-items: center; gap: 14px; text-align: center;
      padding: 32px 24px; border-radius: 28px; border: 1px solid var(--dc-border); background: var(--dc-glass); box-shadow: var(--dc-shadow-lg); }
    .ico { display: grid; place-items: center; width: 64px; height: 64px; border-radius: 20px; color: var(--dc-brand); background: color-mix(in oklab, var(--dc-brand) 14%, transparent); }
    h1 { font: 600 var(--dc-text-2xl) var(--dc-font-display); margin: 0; }
    p { color: var(--dc-text-muted); margin: 0; line-height: 1.5; }
    button { min-height: 52px; width: 100%; border: 0; border-radius: 999px; font-weight: 800; font-size: 1rem; background: var(--dc-gradient); color: var(--dc-brand-ink); cursor: pointer; }
    button:disabled { opacity: 0.6; }
  `,
})
export class WhatsAppStopPage implements OnInit {
  private readonly guest = inject(GuestStore);
  readonly token = input.required<string>();
  protected readonly info = signal<{ restaurant: string; phoneHint: string; optedIn: boolean } | null>(null);
  protected readonly done = signal(false);
  protected readonly busy = signal(false);
  protected readonly error = signal('');

  async ngOnInit() {
    if (!/^[0-9a-f]{64}$/.test(this.token())) {
      this.error.set('This link is incomplete. Open it again from the WhatsApp message.');
      return;
    }
    try {
      this.info.set(await this.guest.stopInfo(this.token()));
    } catch (err) {
      this.error.set(errorMessage(err));
    }
  }

  protected async stop() {
    this.busy.set(true);
    try {
      await this.guest.stopMessages(this.token());
      this.done.set(true);
    } catch (err) {
      this.error.set(errorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }
}
