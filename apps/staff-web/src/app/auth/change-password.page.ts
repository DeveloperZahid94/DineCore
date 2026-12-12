import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { AuthStore, ToastService, errorMessage } from '@dinecore/web-core';
import { IconComponent } from '@dinecore/ui';
import { AuthLayoutComponent } from './auth-layout.component';
import { homeFor } from '../core/guards';

/**
 * Forced after signing in with a temporary password (new restaurant created
 * by DineCore, or a support reset), and available any time from the user menu.
 */
@Component({
  selector: 'dc-change-password-page',
  imports: [FormsModule, RouterLink, AuthLayoutComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dc-auth-layout
      [title]="forced() ? 'Choose your own password' : 'Change password'"
      [subtitle]="forced() ? 'One quick step before you start' : 'You will stay signed in on this device only'">
      @if (forced()) {
        <p class="dc-alert dc-alert--info notice" role="status">
          <dc-icon name="shield" [size]="18" />
          <span>Welcome{{ firstName() ? ', ' + firstName() : '' }}! You signed in with a temporary password from DineCore.
            Choose a password only you know to continue.</span>
        </p>
      }
      <form class="form" (ngSubmit)="submit()" #f="ngForm">
        @if (error()) { <p class="dc-alert" role="alert">{{ error() }}</p> }
        <label class="dc-field"><span>{{ forced() ? 'Temporary password' : 'Current password' }}</span>
          <input class="dc-input" type="password" name="current" [(ngModel)]="current" required autocomplete="current-password" />
        </label>
        <label class="dc-field"><span>New password</span>
          <input class="dc-input" type="password" name="next" [(ngModel)]="next" required minlength="10" maxlength="128" autocomplete="new-password" />
          <small>At least 10 characters. A short sentence is easy to remember and hard to guess.</small>
        </label>
        <label class="dc-field"><span>Confirm new password</span>
          <input class="dc-input" type="password" name="confirm" [(ngModel)]="confirm" required autocomplete="new-password"
            [attr.aria-invalid]="mismatch() ? 'true' : null" />
          @if (mismatch()) { <small class="err">The passwords do not match.</small> }
        </label>
        <button class="dc-btn dc-btn--primary dc-btn--lg dc-btn--block" type="submit" [disabled]="busy() || !f.valid || mismatch()">
          <dc-icon name="lock" [size]="18" />{{ busy() ? 'Saving…' : 'Save password' }}
        </button>
        @if (forced()) {
          <button class="dc-btn dc-btn--ghost dc-btn--block" type="button" (click)="signOut()">Sign out</button>
        } @else {
          <a class="dc-btn dc-btn--ghost dc-btn--block" routerLink="/">Cancel</a>
        }
      </form>
    </dc-auth-layout>
  `,
  styleUrl: './auth.scss',
  styles: `
    .notice { display: flex; gap: 10px; align-items: flex-start; margin-bottom: 16px; }
    .err { color: var(--dc-danger); }
  `,
})
export class ChangePasswordPage {
  private readonly auth = inject(AuthStore);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);

  protected readonly forced = this.auth.mustChangePassword;
  protected readonly firstName = computed(() => this.auth.user()?.fullName.split(' ')[0] ?? '');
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
      await this.router.navigateByUrl(homeFor(this.auth));
    } catch (err) {
      this.error.set(errorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }

  protected async signOut() {
    await this.auth.logout();
    await this.router.navigate(['/login']);
  }
}
