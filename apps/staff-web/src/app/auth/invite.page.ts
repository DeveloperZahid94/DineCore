import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, OnInit, inject, input, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { API_URL, AuthStore, errorMessage } from '@dinecore/web-core';
import { AuthLayoutComponent } from './auth-layout.component';
import { homeFor } from '../core/guards';

interface Preview { email: string; fullName: string; restaurantName: string; roleName: string }

@Component({
  selector: 'dc-invite-page',
  imports: [FormsModule, AuthLayoutComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dc-auth-layout [title]="preview() ? 'Join ' + preview()!.restaurantName : 'Join your team'"
                    [subtitle]="preview() ? 'You were invited as ' + preview()!.roleName + '.' : ''">
      @if (invalid()) {
        <p class="dc-alert" role="alert">This invitation is invalid or has expired. Ask your manager to send a new one.</p>
      } @else if (preview(); as p) {
        <form class="form" (ngSubmit)="submit()" #f="ngForm">
          @if (error()) { <p class="dc-alert" role="alert">{{ error() }}</p> }
          <label class="dc-field"><span>Email</span><input class="dc-input" [value]="p.email" disabled /></label>
          <label class="dc-field"><span>Create a password</span>
            <input class="dc-input" type="password" name="password" [(ngModel)]="password" required minlength="10" autocomplete="new-password"/>
            <small>At least 10 characters.</small>
          </label>
          <button class="dc-btn dc-btn--primary dc-btn--lg dc-btn--block" type="submit" [disabled]="busy() || !f.valid">Join {{ p.restaurantName }}</button>
        </form>
      } @else {
        <div class="dc-skeleton" style="height: 180px"></div>
      }
    </dc-auth-layout>
  `,
  styleUrl: './auth.scss',
})
export class InvitePage implements OnInit {
  readonly token = input<string>('');
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly auth = inject(AuthStore);
  private readonly router = inject(Router);
  protected readonly preview = signal<Preview | null>(null);
  protected readonly invalid = signal(false);
  protected readonly busy = signal(false);
  protected readonly error = signal('');
  protected password = '';

  async ngOnInit() {
    try {
      this.preview.set(await firstValueFrom(this.http.get<Preview>(`${this.api}/api/v1/auth/invites/${encodeURIComponent(this.token())}`)));
    } catch {
      this.invalid.set(true);
    }
  }

  protected async submit() {
    this.busy.set(true);
    try {
      await this.auth.acceptInvite(this.token(), this.password);
      await this.router.navigateByUrl(homeFor(this.auth));
    } catch (err) {
      this.error.set(errorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }
}
