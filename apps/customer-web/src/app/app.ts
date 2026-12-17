import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { RouterOutlet } from '@angular/router';
import { ServiceStatusComponent } from '@dinecore/ui';
import { ServiceStatusStore } from '@dinecore/web-core';
import { GuestStore } from './state/guest.store';

@Component({
  selector: 'dc-root',
  imports: [RouterOutlet, ServiceStatusComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `<a class="skip" href="#main">Skip to menu</a><dc-service-status /><router-outlet />`,
  styles: `
    .skip {
      position: fixed;
      top: -100px;
      left: 16px;
      z-index: 100;
      padding: 10px 16px;
      border-radius: 12px;
      background: var(--dc-text);
      color: var(--dc-bg);
      font-weight: 800;
    }
    .skip:focus {
      top: 12px;
    }
  `,
})
export class App {
  constructor() {
    const guest = inject(GuestStore);
    inject(ServiceStatusStore).start(() => guest.serviceStatus());
  }
}
