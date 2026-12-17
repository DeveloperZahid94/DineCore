import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { ToastService, errorMessage } from '@dinecore/web-core';
import { IconComponent } from '@dinecore/ui';
import { PlatformAuth } from './platform-auth';

/** A signed-in platform admin replaces their own password. */
@Component({
  selector: 'dc-change-password-page',
  imports: [FormsModule, RouterLink, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <main class="wrap">
      <form class="dc-card card" (ngSubmit)="submit()" #f="ngForm">
        <span class="dc-icon-tile dc-icon-tile--violet" aria-hidden="true"><dc-icon name="key" /></span>
        <h1>Change password</h1>
        <p class="dc-faint">For {{ auth.admin()?.email }}. You stay signed in here; every other device is signed out.</p>
        @if (error()) { <p class="dc-alert" role="alert">{{ error() }}</p> }
        <!-- Lets password managers update the right entry. -->
        <input type="email" name="username" [value]="auth.admin()?.email ?? ''" autocomplete="username" readonly hidden />
        <label class="dc-field"><span>Current password</span>
          <input class="dc-input" type="password" name="current" [(ngModel)]="current" required maxlength="128" autocomplete="current-password" />
        </label>
        <label class="dc-field"><span>New password</span>
          <input class="dc-input" type="password" name="next" [(ngModel)]="next" required [minlength]="min" maxlength="128" autocomplete="new-password" />
          <small>At least {{ min }} characters, used nowhere else. This account controls every restaurant.</small>
        </label>
        <label class="dc-field"><span>Confirm new password</span>
          <input class="dc-input" type="password" name="confirm" [(ngModel)]="confirm" required autocomplete="new-password"
                 [attr.aria-invalid]="mismatch() ? 'true' : null" />
          @if (mismatch()) { <small class="err" role="status">The passwords do not match.</small> }
        </label>
        <button class="dc-btn dc-btn--primary dc-btn--lg dc-btn--block" type="submit" [disabled]="busy() || !f.valid || mismatch()">
          <dc-icon name="lock" [size]="18" />{{ busy() ? 'Saving…' : 'Save password' }}
        </button>
        <a class="dc-btn dc-btn--ghost dc-btn--block" routerLink="/">Cancel</a>
      </form>
    </main>
  `,
  styles: `
    .wrap { display: grid; place-items: center; min-height: 100dvh; padding: var(--dc-gutter); }
    .card { display: flex; flex-direction: column; gap: 16px; width: min(440px, 100%); padding: 32px; }
    h1 { margin: 0; font-size: var(--dc-text-2xl); letter-spacing: -0.02em; }
    p { margin: 0; overflow-wrap: anywhere; }
    .err { color: var(--dc-danger); }
  `,
})
export class ChangePasswordPage {
  protected readonly auth = inject(PlatformAuth);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);

  protected readonly min = 12;
  protected readonly current = signal('');
  protected readonly next = signal('');
  protected readonly confirm = signal('');
  protected readonly busy = signal(false);
  protected readonly error = signal('');
  protected readonly mismatch = computed(() => !!this.confirm() && this.confirm() !== this.next());

  protected async submit() {
    if (this.mismatch()) return;
    this.busy.set(true);
    this.error.set('');
    try {
      await this.auth.changePassword(this.current(), this.next());
      this.toast.success('Password saved. Other devices were signed out.');
      await this.router.navigateByUrl('/');
    } catch (err) {
      this.error.set(errorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }
}
