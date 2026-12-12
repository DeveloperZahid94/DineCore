import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, inject, input, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { API_URL, errorMessage } from '@dinecore/web-core';
import { AuthLayoutComponent } from './auth-layout.component';

@Component({
  selector: 'dc-reset-page',
  imports: [FormsModule, RouterLink, AuthLayoutComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dc-auth-layout title="Choose a new password">
      @if (done()) {
        <p class="dc-alert dc-alert--info" role="status">Your password was changed and you were signed out everywhere.</p>
        <a class="dc-btn dc-btn--primary dc-btn--block" routerLink="/login">Sign in</a>
      } @else {
        <form class="form" (ngSubmit)="submit()" #f="ngForm">
          @if (error()) { <p class="dc-alert" role="alert">{{ error() }}</p> }
          <label class="dc-field"><span>New password</span>
            <input class="dc-input" type="password" name="password" [(ngModel)]="password" required minlength="10" autocomplete="new-password"/>
            <small>At least 10 characters.</small>
          </label>
          <button class="dc-btn dc-btn--primary dc-btn--lg dc-btn--block" type="submit" [disabled]="busy() || !f.valid || !token()">Save password</button>
        </form>
      }
    </dc-auth-layout>
  `,
  styleUrl: './auth.scss',
})
export class ResetPage {
  readonly token = input<string>('');
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  protected password = '';
  protected readonly busy = signal(false);
  protected readonly done = signal(false);
  protected readonly error = signal('');

  protected async submit() {
    this.busy.set(true);
    this.error.set('');
    try {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/auth/reset-password`, { token: this.token(), password: this.password }));
      this.done.set(true);
    } catch (err) {
      this.error.set(errorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }
}
