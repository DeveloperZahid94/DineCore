import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { AuthStore, errorCode, errorMessage, fieldErrors, isSignInUrl } from '@dinecore/web-core';
import { IconComponent } from '@dinecore/ui';
import { AuthLayoutComponent } from './auth-layout.component';
import { ConfirmComponent } from '../pages/dashboard/shared/confirm.component';
import { homeFor } from '../core/guards';
import { DEMO_ACCOUNTS, type DemoAccount } from './demo-accounts';

@Component({
  selector: 'dc-login-page',
  imports: [FormsModule, RouterLink, AuthLayoutComponent, IconComponent, ConfirmComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'dc-theme-dark' }, // its dialog too
  template: `
    <dc-auth-layout title="Welcome back" subtitle="Sign in to your restaurant">
      <form class="form" (ngSubmit)="submit()" #f="ngForm">
        @if (error()) { <p class="dc-alert" role="alert">{{ error() }}</p> }
        @else if (auth.endedReason(); as reason) { <p class="dc-alert dc-alert--info" role="status">{{ reason }}</p> }
        <label class="dc-field"><span>Email</span>
          <input class="dc-input" type="email" name="email" [(ngModel)]="email" required autocomplete="email"/>
        </label>
        <label class="dc-field"><span>Password</span>
          <input class="dc-input" type="password" name="password" [(ngModel)]="password" required autocomplete="current-password" />
        </label>
        <a class="link right" routerLink="/forgot-password">Forgot password?</a>
        <button class="dc-btn dc-btn--primary dc-btn--lg dc-btn--block" type="submit" [disabled]="busy() || !f.valid">
          {{ busy() ? 'Signing in…' : 'Sign in' }}
        </button>
        @if (demoAccounts.length) {
          <section class="demo" aria-label="Demo accounts">
            <p class="demo-title">Demo accounts <span>development only</span></p>
            <div class="demo-list">
              @for (a of demoAccounts; track a.email) {
                <button type="button" class="demo-btn" (click)="useDemo(a)" [attr.aria-label]="'Fill in the ' + a.role + ' demo account'">
                  <dc-icon [name]="a.icon" [size]="16" />{{ a.role }}
                </button>
              }
            </div>
            <p class="demo-hint">Fills in the details — then press Sign in. Run <code>npm run seed:demo</code> first.</p>
          </section>
        }
      </form>
    </dc-auth-layout>

    <!-- One device at a time: the right password, but this account is in use elsewhere. -->
    <dc-confirm [open]="!!elsewhere()" title="Already signed in on another device" [danger]="false" [busy]="busy()"
                [message]="elsewhereMessage()" confirmLabel="Sign in here" (confirmed)="submit(true)" (cancelled)="elsewhere.set(null)" />
  `,
  styleUrl: './auth.scss',
})
export class LoginPage {
  readonly returnUrl = input<string>();
  protected readonly auth = inject(AuthStore);
  private readonly router = inject(Router);
  protected email = '';
  protected password = '';
  protected readonly demoAccounts = DEMO_ACCOUNTS;
  protected readonly busy = signal(false);
  protected readonly error = signal('');
  /** Where else this account is signed in, while asking "sign in here instead?". */
  protected readonly elsewhere = signal<{ device: string; lastSeen: string } | null>(null);
  protected readonly elsewhereMessage = computed(() => {
    const e = this.elsewhere();
    if (!e) return '';
    return `This account is signed in on ${e.device}${lastActive(e.lastSeen)}. Sign in here instead? That device will be signed out.`;
  });

  protected useDemo(a: DemoAccount) {
    this.email = a.email;
    this.password = a.password;
    this.error.set('');
  }

  protected async submit(replace = false) {
    this.busy.set(true);
    this.error.set('');
    try {
      await this.auth.login({ email: this.email, password: this.password, ...(replace ? { replace: true } : {}) });
      this.elsewhere.set(null);
      const target = this.returnUrl();
      // Only a page inside the app (never another sign-in page: the router would stay put).
      const safe = !!target && target.startsWith('/') && !target.startsWith('//') && !isSignInUrl(target);
      await this.router.navigateByUrl(safe ? target : homeFor(this.auth), { replaceUrl: true });
    } catch (err) {
      if (errorCode(err) === 'session_active') {
        const d = fieldErrors(err);
        this.elsewhere.set({ device: d['device'] || 'another device', lastSeen: d['lastSeen'] ?? '' });
      } else {
        this.elsewhere.set(null);
        this.error.set(errorMessage(err));
      }
    } finally {
      this.busy.set(false);
    }
  }
}

/** " (last active 3 minutes ago)" from an ISO time; empty if unknown. */
function lastActive(iso: string): string {
  const t = Date.parse(iso);
  if (!iso || Number.isNaN(t)) return '';
  const min = Math.max(0, Math.round((Date.now() - t) / 60_000));
  if (min < 1) return ' (active just now)';
  if (min < 60) return ` (last active ${min} minute${min === 1 ? '' : 's'} ago)`;
  const h = Math.round(min / 60);
  if (h < 24) return ` (last active ${h} hour${h === 1 ? '' : 's'} ago)`;
  return ` (last active ${new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })})`;
}
