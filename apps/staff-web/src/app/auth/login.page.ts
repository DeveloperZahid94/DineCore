import { ChangeDetectionStrategy, Component, inject, input, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { AuthStore, errorMessage } from '@dinecore/web-core';
import { IconComponent } from '@dinecore/ui';
import { AuthLayoutComponent } from './auth-layout.component';
import { homeFor } from '../core/guards';
import { DEMO_ACCOUNTS, type DemoAccount } from './demo-accounts';

@Component({
  selector: 'dc-login-page',
  imports: [FormsModule, RouterLink, AuthLayoutComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dc-auth-layout title="Welcome back" subtitle="Sign in to your restaurant">
      <form class="form" (ngSubmit)="submit()" #f="ngForm">
        @if (error()) { <p class="dc-alert" role="alert">{{ error() }}</p> }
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
        <p class="alt">New to DineCore? <a class="link" routerLink="/register">Create your restaurant</a></p>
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
  `,
  styleUrl: './auth.scss',
})
export class LoginPage {
  readonly returnUrl = input<string>();
  private readonly auth = inject(AuthStore);
  private readonly router = inject(Router);
  protected email = '';
  protected password = '';
  protected readonly demoAccounts = DEMO_ACCOUNTS;
  protected readonly busy = signal(false);
  protected readonly error = signal('');

  protected useDemo(a: DemoAccount) {
    this.email = a.email;
    this.password = a.password;
    this.error.set('');
  }

  protected async submit() {
    this.busy.set(true);
    this.error.set('');
    try {
      await this.auth.login({ email: this.email, password: this.password });
      const target = this.returnUrl();
      await this.router.navigateByUrl(target && target.startsWith('/') && !target.startsWith('//') ? target : homeFor(this.auth));
    } catch (err) {
      this.error.set(errorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }
}
