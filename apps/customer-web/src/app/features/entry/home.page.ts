import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { GuestStore } from '../../state/guest.store';
import { AuroraComponent, IconComponent, SceneComponent } from '@dinecore/ui';

/** Landing when opened without a QR code. */
@Component({
  selector: 'dc-home-page',
  imports: [RouterLink, AuroraComponent, SceneComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <main class="splash" id="main">
      <dc-aurora class="bg" [intensity]="0.9" />
      <div class="scene" aria-hidden="true"><dc-scene variant="dining" /></div>
      <div class="card">
        <span class="scan" aria-hidden="true"><span></span></span>
        <h1>Scan the QR code on your table</h1>
        <p>Your menu opens instantly — no app to install. Order, track your food and ask for the bill from your phone.</p>
        @if (guest.hasSession()) {
          <a class="cta" routerLink="/menu">Back to my table</a>
        }
        <a class="link" routerLink="/preview">Explore the demo menu <dc-icon name="arrowRight" [size]="16" /></a>
      </div>
    </main>
  `,
  styleUrl: './entry.scss',
})
export class HomePage {
  protected readonly guest = inject(GuestStore);
}
