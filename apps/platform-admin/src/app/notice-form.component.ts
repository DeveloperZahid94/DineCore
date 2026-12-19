import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { IconComponent, NoticeBarComponent } from '@dinecore/ui';
import { ToastService, errorMessage } from '@dinecore/web-core';
import { PlatformApi } from './platform-api';

type Mode = 'message' | 'warn' | 'stop';
const DAY = 86_400_000;
/** Value for <input type="datetime-local">, in this computer's time zone. */
const local = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

/** Suggested words, by who is addressed and what happens. Anything typed by the admin is kept. */
const TEXT: Record<'one' | 'all', Record<Mode, string>> = {
  one: {
    message: 'Your DineCore bill is unpaid. Please pay it to keep your service running.',
    warn: 'Your DineCore bill is unpaid. Please pay it to keep your service running.',
    stop: 'Your service is paused because your DineCore bill is unpaid. Please pay it to continue.',
  },
  all: {
    message: 'DineCore will be updated tonight. You can keep working as usual.',
    warn: 'Planned maintenance. Please finish open orders and bills before then.',
    stop: 'We are updating DineCore and will be back shortly. Your data is safe.',
  },
};
const GUEST_STOP = 'Ordering from your phone is not available right now. Please ask a member of staff.';

/** Writes a message, pauses a restaurant or switches maintenance mode on. */
@Component({
  selector: 'dc-notice-form',
  imports: [FormsModule, IconComponent, NoticeBarComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <form class="pa-sheet" (ngSubmit)="save()">
      <header><h2>{{ fixed() ? 'Message or pause: ' + fixed()!.name : 'New message' }}</h2></header>

      <div class="pa-cols">
      <div class="pa-col">

      @if (!fixed()) {
        <label class="dc-field"><span>Who is it for?</span>
          <select class="dc-select" name="tenant" [ngModel]="picked()" (ngModelChange)="picked.set($event)">
            <option value="">All restaurants</option>
            @for (r of restaurants(); track r.id) { <option [value]="r.id">{{ r.name }}</option> }
          </select>
        </label>
      }

      <fieldset class="modes">
        <legend>What should happen?</legend>
        @for (m of modes(); track m.id) {
          <label class="mode" [class.on]="mode() === m.id" [class.danger]="m.id === 'stop'">
            <input type="radio" name="mode" [value]="m.id" [ngModel]="mode()" (ngModelChange)="mode.set($event)" />
            <dc-icon [name]="m.icon" [size]="18" /><span><strong>{{ m.label }}</strong><small>{{ m.hint }}</small></span>
          </label>
        }
      </fieldset>
      <div class="dc-form-grid">
      @if (mode() === 'warn') {
        <label class="dc-field"><span>Service stops on</span><input class="dc-input" type="datetime-local" name="stops" required [min]="min" [(ngModel)]="stopsAt" /></label>
      }
      <label class="dc-field"><span>{{ mode() === 'message' ? 'Hide it on (optional)' : 'Back on (optional)' }}</span><input class="dc-input" type="datetime-local" name="ends" [min]="min" [(ngModel)]="endsAt" />
        <small>Leave empty to switch it off yourself.</small></label>
      </div>
      </div>

      <div class="pa-col">

      <label class="dc-field"><span>Message for the restaurant's staff</span>
        <textarea class="dc-textarea" name="message" rows="3" required minlength="3" maxlength="300" [ngModel]="message()" (ngModelChange)="typed.set($event)"></textarea></label>

      <label class="dc-check"><input type="checkbox" name="guests" [(ngModel)]="tellGuests" />{{ mode() === 'stop' ? 'Use my own words for guests' : 'Also show a message to guests' }}</label>
      @if (tellGuests()) {
        <label class="dc-field"><span>Message for guests</span><input class="dc-input" name="guest" required minlength="3" maxlength="300" [(ngModel)]="guestMessage" placeholder="Guests see this on their phones" /></label>
      } @else {
        <p class="pa-small">{{ mode() === 'message' ? 'Guests see nothing.' : 'When the service stops, guests only see: “' + guestStop + '” They never see the message above.' }}</p>
      }

      @if (tenantId()) {
        <label class="dc-check"><input type="checkbox" name="paid" [(ngModel)]="untilPaid" />Switch off by itself when the unpaid invoice is paid</label>
      }

      <div class="preview"><span class="dc-faint">Staff will see</span>
        @if (mode() === 'stop') { <p class="stopped"><dc-icon [name]="tenantId() ? 'lock' : 'settings'" [size]="18" /><span><strong>{{ tenantId() ? 'Service paused' : 'Down for maintenance' }}</strong>{{ message() }}</span></p> }
        @else { <dc-notice-bar [tone]="tone()" [message]="message() || '…'" [stopsAt]="mode() === 'warn' && stopsAt() ? iso(stopsAt()) : null" /> }
      </div>
      @if (mode() !== 'message') {
        <p class="dc-alert" role="note">{{ mode() === 'stop' ? 'This stops ' : 'From that moment this stops ' }}<strong>{{ who() }}</strong>: staff cannot work and guests cannot order, even at tables with open bills. This console keeps working.</p>
        <label class="dc-field"><span>Your password</span><input class="dc-input" type="password" name="password" required autocomplete="current-password" [(ngModel)]="password" /></label>
      }
      @if (error()) { <p class="dc-alert" role="alert">{{ error() }}</p> }
      </div>
      </div>
      <div class="pa-sheet-foot">
        <button class="dc-btn" [class.dc-btn--danger]="mode() === 'stop'" [class.dc-btn--primary]="mode() !== 'stop'" type="submit"
                [disabled]="busy() || message().trim().length < 3 || (mode() !== 'message' && !password()) || (mode() === 'warn' && !stopsAt())">
          <dc-icon [name]="mode() === 'stop' ? 'ban' : 'send'" [size]="16" />{{ busy() ? 'Saving…' : mode() === 'stop' ? (tenantId() ? 'Pause now' : 'Start maintenance') : 'Show message' }}</button>
      </div>
    </form>
  `,
  styles: `
    .modes { display: grid; gap: 8px; margin: 0; padding: 0; border: 0; legend { margin-bottom: 6px; font-size: var(--dc-text-sm); font-weight: 800; } }
    .mode { display: flex; align-items: center; gap: 12px; min-height: 56px; padding: 8px 14px; border: 1px solid var(--dc-border); border-radius: var(--dc-radius-md); cursor: pointer;
      input { flex: none; width: 20px; height: 20px; accent-color: var(--dc-brand-2); } dc-icon { flex: none; color: var(--dc-brand-2); } span { display: flex; flex-direction: column; } small { color: var(--dc-text-faint); font-size: var(--dc-text-xs); }
      &.on { border-color: color-mix(in oklab, var(--dc-brand) 55%, transparent); background: color-mix(in oklab, var(--dc-brand) 8%, transparent); }
      &.danger dc-icon { color: var(--dc-danger); } }
    .preview { display: flex; flex-direction: column; gap: 6px; font-size: var(--dc-text-xs); dc-notice-bar { border: 1px solid var(--dc-border); border-radius: var(--dc-radius-md); overflow: hidden; } }
    .stopped { display: flex; gap: 12px; margin: 0; padding: 14px; border: 1px solid var(--dc-border); border-radius: var(--dc-radius-md); font-size: var(--dc-text-sm); dc-icon { flex: none; color: var(--dc-danger); } span { display: flex; flex-direction: column; gap: 2px; } }
  `,
})
export class NoticeFormComponent {
  private readonly api = inject(PlatformApi);
  private readonly toast = inject(ToastService);
  /** Opened from one restaurant: no choice of who. */
  readonly fixed = input<{ id: string; name: string } | null>(null);
  readonly restaurants = input<{ id: string; name: string }[]>([]);
  readonly saved = output<void>();

  protected readonly guestStop = GUEST_STOP;
  protected readonly min = local(new Date());
  protected readonly picked = signal('');
  protected readonly mode = signal<Mode>('message');
  protected readonly typed = signal<string | null>(null);
  protected readonly tellGuests = signal(false);
  protected readonly guestMessage = signal('');
  protected readonly untilPaid = signal(false);
  protected readonly stopsAt = signal(local(new Date(Date.now() + 7 * DAY)));
  protected readonly endsAt = signal('');
  protected readonly password = signal('');
  protected readonly busy = signal(false);
  protected readonly error = signal('');

  protected readonly tenantId = computed(() => this.fixed()?.id ?? (this.picked() || null));
  protected readonly who = computed(() => this.fixed()?.name ?? this.restaurants().find((r) => r.id === this.picked())?.name ?? 'every restaurant');
  protected readonly message = computed(() => this.typed() ?? TEXT[this.tenantId() ? 'one' : 'all'][this.mode()]);
  protected readonly tone = computed(() => (this.mode() === 'warn' ? 'danger' : this.tenantId() ? 'warning' : 'info') as 'info' | 'warning' | 'danger');
  protected readonly modes = computed(() => [
    { id: 'message' as const, icon: 'info' as const, label: 'Show a message', hint: 'A banner at the top. Everything keeps working.' },
    { id: 'warn' as const, icon: 'hourglass' as const, label: 'Warn now, stop later', hint: 'A banner with a countdown, then the service stops by itself.' },
    this.tenantId()
      ? { id: 'stop' as const, icon: 'ban' as const, label: 'Pause this restaurant now', hint: 'Staff and guests see a full-screen message.' }
      : { id: 'stop' as const, icon: 'settings' as const, label: 'Maintenance mode now', hint: 'Stops every restaurant until you switch it off.' },
  ]);

  protected iso(value: string) {
    return new Date(value).toISOString();
  }

  protected async save() {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    const mode = this.mode();
    try {
      await this.api.createNotice({
        tenantId: this.tenantId(), tone: this.tone(), message: this.message().trim(), guestMessage: this.tellGuests() ? this.guestMessage().trim() : null,
        stopsAt: mode === 'stop' ? new Date().toISOString() : mode === 'warn' ? this.iso(this.stopsAt()) : null,
        endsAt: this.endsAt() ? this.iso(this.endsAt()) : null,
        untilPaid: !!this.tenantId() && this.untilPaid(),
        ...(mode === 'message' ? {} : { password: this.password() }),
      });
      this.toast.success(mode !== 'stop' ? 'The message is showing.' : this.tenantId() ? `${this.who()} is paused now.` : 'Maintenance mode is on.');
      this.saved.emit();
    } catch (err) {
      this.error.set(errorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }
}
