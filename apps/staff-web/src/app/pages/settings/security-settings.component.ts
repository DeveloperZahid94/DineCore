import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, inject, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { IDLE_MINUTE_CHOICES, type SecuritySettings } from '@dinecore/contracts';
import { API_URL, AuthStore, ToastService, errorMessage } from '@dinecore/web-core';
import { IconComponent } from '@dinecore/ui';

const label = (m: number) => (m >= 60 ? `${m / 60} hour${m === 60 ? '' : 's'}` : `${m} minutes`);

/** Sign-in rules for everyone in the restaurant: idle sign-out, one device at a time. Owners only. */
@Component({
  selector: 'dc-security-settings',
  imports: [FormsModule, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (loaded()) {
      <form class="dc-card form" (ngSubmit)="save()">
        <h2><span class="dc-icon-tile dc-icon-tile--info"><dc-icon name="shield" [size]="18" /></span>Sign-in &amp; security</h2>

        <label class="dc-field"><span>Sign out a screen nobody is using after</span>
          <select class="dc-select" name="idle" [(ngModel)]="idle">
            <option [ngValue]="null" [selected]="idle === null">Never</option>
            @for (m of choices; track m) { <option [ngValue]="m" [selected]="idle === m">{{ label(m) }}</option> }
          </select>
        </label>
        <p class="dc-faint">When nobody touches a screen for this long it asks <strong>“Are you still there?”</strong>. If nobody answers
          within a minute, it signs out. A phone or computer that was asleep longer is signed out when it wakes.
          The kitchen display is never signed out.</p>

        <label class="onoff" [class.on]="oneDevice"><input type="checkbox" name="oneDevice" [(ngModel)]="oneDevice" />
          <span class="state">{{ oneDevice ? 'ON' : 'OFF' }}</span>
          <span>One device at a time per person</span></label>
        <p class="dc-faint">Signing in on a new device asks <strong>“Already signed in on another device. Sign in here instead?”</strong>
          and, if confirmed, signs the other device out at once. Turn this off only if several devices share one login.</p>

        <p class="dc-faint">Changes reach every device within 15 minutes, and this one straight away.</p>
        <div class="actions"><button type="submit" class="dc-btn dc-btn--primary" [disabled]="saving()"><dc-icon name="save" [size]="16" />Save</button></div>
      </form>
    } @else {
      <div class="dc-card"><p class="dc-faint">Loading…</p></div>
    }
  `,
  styles: `
    .form { display: flex; flex-direction: column; gap: var(--dc-space-3); max-width: 720px; }
    h2 { display: flex; align-items: center; gap: 12px; font-size: var(--dc-text-xl); }
    .onoff { display: flex; align-items: center; gap: 12px; min-height: 52px; padding: 8px 14px; border-radius: var(--dc-radius-md); cursor: pointer; font-weight: 700;
      border: 1px solid var(--dc-border); background: var(--dc-surface); margin-top: var(--dc-space-3);
      input { width: 22px; height: 22px; accent-color: var(--dc-success); }
      .state { padding: 2px 10px; border-radius: var(--dc-radius-pill); font-size: var(--dc-text-xs); letter-spacing: 0.08em; background: var(--dc-surface-3); }
      &.on { border-color: color-mix(in oklab, var(--dc-success) 45%, var(--dc-border)); .state { background: var(--dc-success); color: var(--dc-brand-ink); } } }
    .actions { display: flex; justify-content: flex-end; }
  `,
})
export class SecuritySettingsComponent {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly auth = inject(AuthStore);
  private readonly toast = inject(ToastService);
  /** The restaurant's version changed: the Restaurant tab must reload before saving. */
  readonly saved = output<void>();

  protected choices: readonly number[] = IDLE_MINUTE_CHOICES;
  protected readonly label = label;
  protected readonly loaded = signal(false);
  protected readonly saving = signal(false);
  protected idle: number | null = null;
  protected oneDevice = true;
  private version = 0;

  constructor() {
    void this.load();
  }

  private async load() {
    try {
      const s = await firstValueFrom(this.http.get<SecuritySettings>(`${this.api}/api/v1/tenant/security`));
      this.idle = s.idleMinutes;
      // A limit saved some other way still shows (and stays) as it is.
      if (s.idleMinutes !== null && !this.choices.some((m) => m === s.idleMinutes)) this.choices = [...this.choices, s.idleMinutes].sort((a, b) => a - b);
      this.oneDevice = s.oneDevice;
      this.version = s.version;
      this.loaded.set(true);
    } catch (err) {
      this.toast.error(errorMessage(err));
    }
  }

  protected async save() {
    this.saving.set(true);
    try {
      const r = await firstValueFrom(
        this.http.put<{ version: number }>(`${this.api}/api/v1/tenant/security`, {
          version: this.version, idleMinutes: this.idle, oneDevice: this.oneDevice,
        }),
      );
      this.version = r.version;
      this.saved.emit();
      await this.auth.refresh(); // this device picks up the new idle limit now
      this.toast.success(this.idle ? `Screens sign out after ${label(this.idle)} without use` : 'Sign-in rules saved');
    } catch (err) {
      this.toast.error(errorMessage(err));
    } finally {
      this.saving.set(false);
    }
  }
}
