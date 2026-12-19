import { ChangeDetectionStrategy, Component, OnInit, inject, input, signal } from '@angular/core';
import { Router } from '@angular/router';
import type { OrderLocationMode } from '@dinecore/contracts';
import { errorCode, errorMessage } from '@dinecore/web-core';
import { AuroraComponent, IconComponent, SceneComponent, applyRestaurantLook } from '@dinecore/ui';
import { GuestStore } from '../../state/guest.store';
import { locate, locateFailureText } from '../../state/locate';

const REASONS: Record<string, string> = {
  restaurant_unavailable: 'This restaurant is not taking orders online right now. Please ask a member of staff.',
  branch_closed: 'This branch is closed at the moment.',
  table_unavailable: 'This table is not available for ordering. Please ask a member of staff.',
};

interface TableInfo { restaurantName: string; branchName: string; tableLabel: string; locationCheck?: OrderLocationMode }

/**
 * /t/:token — the page a table QR code opens. When the restaurant takes orders only
 * on its premises, the phone's location is checked once before the table opens.
 */
@Component({
  selector: 'dc-qr-page',
  imports: [AuroraComponent, SceneComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <main class="splash" id="main">
      <dc-aurora class="bg" [intensity]="0.9" />
      <!-- three.js (~600 kB) only for screens a guest stays on; a normal scan moves to the menu within a second. -->
      @if (error() || asking()) {
        <div class="scene" aria-hidden="true"><dc-scene variant="orbs" /></div>
      }
      @if (error()) {
        <div class="card" role="alert">
          <span class="dc-icon-tile dc-icon-tile--danger dc-icon-tile--lg" aria-hidden="true"><dc-icon [name]="away() ? 'pin' : 'alert'" [size]="24" /></span>
          <h1>{{ away() ? 'Order at the restaurant' : 'We couldn’t open this table' }}</h1>
          <p>{{ error() }}</p>
          @if (away()) {
            <p class="small">This QR code works only inside {{ info()?.restaurantName ?? 'the restaurant' }}. If you are at your table, try again.</p>
            <button type="button" class="dc-btn dc-btn--primary" (click)="shareAndJoin()"><dc-icon name="refresh" [size]="16" />Try again</button>
          }
        </div>
      } @else if (asking() && info(); as i) {
        <div class="card" role="dialog" aria-labelledby="loc-title">
          <span class="dc-icon-tile dc-icon-tile--brand dc-icon-tile--lg" aria-hidden="true"><dc-icon name="pin" [size]="24" /></span>
          <p class="eyebrow">{{ i.branchName }} · Table {{ i.tableLabel }}</p>
          <h1 id="loc-title">Are you at {{ i.restaurantName }}?</h1>
          <p>Orders here are taken only from inside the restaurant. Share your location once so we can check. It isn’t stored.</p>
          @if (failure()) { <p class="note" role="status">{{ failure() }}</p> }
          <button type="button" class="dc-btn dc-btn--primary dc-btn--lg" [disabled]="busy()" (click)="shareAndJoin()">
            <dc-icon name="pin" [size]="18" />{{ busy() ? 'Checking…' : failure() ? 'Try again' : 'Share my location' }}</button>
          @if (i.locationCheck === 'confirm') {
            <button type="button" class="dc-btn dc-btn--ghost" [disabled]="busy()" (click)="joinWithout()">Continue without it</button>
            <p class="small">Without a location, a waiter confirms your order before the kitchen starts it.</p>
          } @else {
            <p class="small">No luck? Ask a waiter to take your order.</p>
          }
        </div>
      } @else {
        <div class="card" role="status">
          <span class="ring" aria-hidden="true"></span>
          @if (info(); as i) {
            <p class="eyebrow">{{ i.branchName }}</p>
            <h1>{{ i.restaurantName }}</h1>
            <p class="table">Table {{ i.tableLabel }}</p>
          } @else {
            <h1>Opening your table…</h1>
          }
        </div>
      }
    </main>
  `,
  styleUrl: './entry.scss',
  styles: `
    .note { color: var(--dc-warning) !important; font-size: var(--dc-text-sm); }
    .small { font-size: var(--dc-text-sm); color: var(--dc-text-faint) !important; }
    .dc-btn { min-height: 48px; width: 100%; }
  `,
})
export class QrPage implements OnInit {
  readonly token = input.required<string>();
  private readonly guest = inject(GuestStore);
  private readonly router = inject(Router);
  protected readonly info = signal<TableInfo | null>(null);
  protected readonly error = signal('');
  /** Refused because the phone is somewhere else. */
  protected readonly away = signal(false);
  /** Waiting for the guest to share their location. */
  protected readonly asking = signal(false);
  protected readonly failure = signal('');
  protected readonly busy = signal(false);

  async ngOnInit() {
    try {
      const info = await this.guest.resolveQr(this.token());
      this.info.set(info);
      applyRestaurantLook(info);
      if (info.unavailableReason) {
        this.error.set(info.unavailableMessage ?? REASONS[info.unavailableReason] ?? 'This table is not accepting orders right now.');
        return;
      }
      // Already at this table in this tab: no need to ask again.
      if (info.locationCheck && info.locationCheck !== 'off' && !(await this.guest.resume(this.token()))) {
        this.asking.set(true);
        return;
      }
      await this.open();
    } catch (err) {
      this.error.set(errorMessage(err, 'This QR code is not valid. Please ask a member of staff.'));
    }
  }

  protected async shareAndJoin() {
    this.busy.set(true);
    this.failure.set('');
    this.error.set('');
    this.away.set(false);
    this.asking.set(true);
    try {
      const found = await locate();
      if (!found.ok) {
        this.failure.set(locateFailureText(found.reason));
        return;
      }
      await this.open(found.position);
    } finally {
      this.busy.set(false);
    }
  }

  protected async joinWithout() {
    this.busy.set(true);
    try {
      await this.open(null);
    } finally {
      this.busy.set(false);
    }
  }

  private async open(position?: { lat: number; lng: number; accuracy: number } | null) {
    try {
      await this.guest.join(this.token(), position);
      await this.router.navigate(['/menu'], { replaceUrl: true });
    } catch (err) {
      const code = errorCode(err);
      if (code === 'location_needed') {
        this.asking.set(true);
        this.failure.set(errorMessage(err));
        return;
      }
      this.asking.set(false);
      this.away.set(code === 'not_at_restaurant');
      this.error.set(errorMessage(err, 'This QR code is not valid. Please ask a member of staff.'));
    }
  }
}
