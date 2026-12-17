import { ChangeDetectionStrategy, Component, OnInit, inject, input, signal } from '@angular/core';
import { Router } from '@angular/router';
import { errorMessage } from '@dinecore/web-core';
import { AuroraComponent, IconComponent, SceneComponent } from '@dinecore/ui';
import { GuestStore } from '../../state/guest.store';

const REASONS: Record<string, string> = {
  restaurant_unavailable: 'This restaurant is not taking orders online right now. Please ask a member of staff.',
  branch_closed: 'This branch is closed at the moment.',
  table_unavailable: 'This table is not available for ordering. Please ask a member of staff.',
};

/** /t/:token — the page a table QR code opens. */
@Component({
  selector: 'dc-qr-page',
  imports: [AuroraComponent, SceneComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <main class="splash" id="main">
      <dc-aurora class="bg" [intensity]="0.9" />
      <div class="scene" aria-hidden="true"><dc-scene variant="orbs" /></div>
      @if (error()) {
        <div class="card" role="alert">
          <span class="dc-icon-tile dc-icon-tile--danger dc-icon-tile--lg" aria-hidden="true"><dc-icon name="alert" [size]="24" /></span>
          <h1>We couldn't open this table</h1>
          <p>{{ error() }}</p>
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
})
export class QrPage implements OnInit {
  readonly token = input.required<string>();
  private readonly guest = inject(GuestStore);
  private readonly router = inject(Router);
  protected readonly info = signal<{ restaurantName: string; branchName: string; tableLabel: string } | null>(null);
  protected readonly error = signal('');

  async ngOnInit() {
    try {
      const info = await this.guest.resolveQr(this.token());
      this.info.set(info);
      if (info.brandColor) document.documentElement.style.setProperty('--dc-brand', info.brandColor);
      if (info.unavailableReason) {
        this.error.set(info.unavailableMessage ?? REASONS[info.unavailableReason] ?? 'This table is not accepting orders right now.');
        return;
      }
      await this.guest.join(this.token());
      await this.router.navigate(['/menu'], { replaceUrl: true });
    } catch (err) {
      this.error.set(errorMessage(err, 'This QR code is not valid. Please ask a member of staff.'));
    }
  }
}
