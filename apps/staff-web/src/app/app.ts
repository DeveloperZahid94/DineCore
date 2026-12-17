import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, effect, inject, untracked } from '@angular/core';
import { Router, RouterOutlet } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import type { ServiceStatus } from '@dinecore/contracts';
import { ServiceStatusComponent, ToastsComponent } from '@dinecore/ui';
import { API_URL, AuthStore, RealtimeService, ServiceStatusStore } from '@dinecore/web-core';

@Component({
  selector: 'dc-root',
  imports: [RouterOutlet, ToastsComponent, ServiceStatusComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dc-service-status>@if (auth.user()) { <button type="button" class="dc-btn" (click)="signOut()">Sign out</button> }</dc-service-status>
    <router-outlet /><dc-toasts />
  `,
})
export class App {
  protected readonly auth = inject(AuthStore);
  private readonly service = inject(ServiceStatusStore);
  private readonly router = inject(Router);

  constructor() {
    const http = inject(HttpClient);
    const api = inject(API_URL);
    // Signed in: messages for this restaurant too. Before that: only those for everyone.
    this.service.start(() => firstValueFrom(http.get<ServiceStatus>(`${api}/api/v1/${this.auth.user() ? 'service' : 'public/service?app=staff'}`)));
    effect(() => {
      this.auth.user();
      untracked(() => void this.service.load());
    });
    inject(RealtimeService).on(['service.changed'], () => void this.service.load());
  }

  protected async signOut() {
    await this.auth.logout();
    await this.router.navigate(['/login']);
    location.reload();
  }
}
