import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { API_URL, errorMessage } from '@dinecore/web-core';
import { AuthLayoutComponent } from './auth-layout.component';

@Component({
  selector: 'dc-forgot-page',
  imports: [FormsModule, RouterLink, AuthLayoutComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dc-auth-layout title="Reset your password" subtitle="We'll email you a secure link.">
      @if (sent()) {
        <p class="dc-alert dc-alert--info" role="status">If that email is registered, a reset link is on its way. It expires in 30 minutes.</p>
        <a class="dc-btn dc-btn--block" routerLink="/login">Back to sign in</a>
      } @else {
        <form class="form" (ngSubmit)="submit()" #f="ngForm">
          @if (error()) { <p class="dc-alert" role="alert">{{ error() }}</p> }
          <label class="dc-field"><span>Email</span>
            <input class="dc-input" type="email" name="email" [(ngModel)]="email" required autocomplete="email"/>
          </label>
          <button class="dc-btn dc-btn--primary dc-btn--lg dc-btn--block" type="submit" [disabled]="busy() || !f.valid">Send reset link</button>
          <p class="alt"><a class="link" routerLink="/login">Back to sign in</a></p>
        </form>
      }
    </dc-auth-layout>
  `,
  styleUrl: './auth.scss',
})
export class ForgotPage {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  protected email = '';
  protected readonly busy = signal(false);
  protected readonly sent = signal(false);
  protected readonly error = signal('');

  protected async submit() {
    this.busy.set(true);
    try {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/auth/forgot-password`, { email: this.email }));
      this.sent.set(true);
    } catch (err) {
      this.error.set(errorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }
}
