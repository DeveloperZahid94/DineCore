import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { AuthStore, errorMessage, fieldErrors } from '@dinecore/web-core';
import { AuthLayoutComponent } from './auth-layout.component';

const CURRENCIES = ['PKR', 'USD', 'EUR', 'GBP', 'AED', 'SAR', 'INR', 'CAD', 'AUD', 'TRY', 'MYR', 'SGD'];

@Component({
  selector: 'dc-register-page',
  imports: [FormsModule, RouterLink, AuthLayoutComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dc-auth-layout title="Create your restaurant" subtitle="Free 30-day trial. No card required.">
      <form class="form" (ngSubmit)="submit()" #f="ngForm">
        @if (error()) { <p class="dc-alert" role="alert">{{ error() }}</p> }
        <label class="dc-field"><span>Restaurant name</span>
          <input class="dc-input" name="restaurantName" [(ngModel)]="restaurantName" (ngModelChange)="autoSlug($event)" required minlength="2" maxlength="120" />
          @if (errors()['restaurantName']) { <span class="dc-error">{{ errors()['restaurantName'] }}</span> }
        </label>
        <label class="dc-field"><span>Your DineCore address</span>
          <input class="dc-input" name="slug" [(ngModel)]="slug" required pattern="[a-z0-9][a-z0-9-]{1,48}[a-z0-9]" />
          <small>dinecore.app/{{ slug || 'your-restaurant' }}</small>
          @if (errors()['slug']) { <span class="dc-error">{{ errors()['slug'] }}</span> }
        </label>
        <div class="row">
          <label class="dc-field"><span>First branch</span>
            <input class="dc-input" name="branchName" [(ngModel)]="branchName" required minlength="2" placeholder="e.g. Gulberg" />
          </label>
          <label class="dc-field"><span>Currency</span>
            <select class="dc-select" name="currency" [(ngModel)]="currency">
              @for (c of currencies; track c) { <option [value]="c">{{ c }}</option> }
            </select>
          </label>
        </div>
        <label class="dc-field"><span>Time zone</span>
          <select class="dc-select" name="timezone" [(ngModel)]="timezone">
            @for (z of zones; track z) { <option [value]="z">{{ z }}</option> }
          </select>
        </label>
        <label class="dc-field"><span>Your name</span>
          <input class="dc-input" name="ownerName" [(ngModel)]="ownerName" required autocomplete="name" />
        </label>
        <label class="dc-field"><span>Email</span>
          <input class="dc-input" type="email" name="email" [(ngModel)]="email" required autocomplete="email" />
          @if (errors()['email']) { <span class="dc-error">{{ errors()['email'] }}</span> }
        </label>
        <label class="dc-field"><span>Password</span>
          <input class="dc-input" type="password" name="password" [(ngModel)]="password" (ngModelChange)="pw.set($event)" required minlength="10" autocomplete="new-password" />
          <div class="meter" [attr.data-score]="strength()"><span></span><span></span><span></span><span></span></div>
          <small>At least 10 characters. A short phrase is easiest to remember.</small>
        </label>
        <button class="dc-btn dc-btn--primary dc-btn--lg dc-btn--block" type="submit" [disabled]="busy() || !f.valid">
          {{ busy() ? 'Creating…' : 'Create restaurant' }}
        </button>
        <p class="alt">Already on DineCore? <a class="link" routerLink="/login">Sign in</a></p>
      </form>
    </dc-auth-layout>
  `,
  styleUrl: './auth.scss',
})
export class RegisterPage {
  private readonly auth = inject(AuthStore);
  private readonly router = inject(Router);
  protected readonly currencies = CURRENCIES;
  protected readonly zones: string[] = (Intl as unknown as { supportedValuesOf(k: string): string[] }).supportedValuesOf('timeZone');

  protected restaurantName = '';
  protected slug = '';
  protected branchName = '';
  protected currency = 'PKR';
  protected timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  protected ownerName = '';
  protected email = '';
  protected password = '';
  private slugTouched = false;

  protected readonly pw = signal('');
  protected readonly strength = computed(() => {
    const p = this.pw();
    let s = 0;
    if (p.length >= 10) s++;
    if (p.length >= 14) s++;
    if (/[A-Z]/.test(p) && /[a-z]/.test(p)) s++;
    if (/\d|[^A-Za-z0-9]/.test(p)) s++;
    return s;
  });
  protected readonly busy = signal(false);
  protected readonly error = signal('');
  protected readonly errors = signal<Record<string, string>>({});

  protected autoSlug(name: string) {
    if (this.slugTouched && this.slug) return;
    this.slug = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50);
  }

  protected async submit() {
    this.busy.set(true);
    this.error.set('');
    this.errors.set({});
    try {
      await this.auth.register({
        restaurantName: this.restaurantName, slug: this.slug, currency: this.currency, ownerName: this.ownerName,
        email: this.email, password: this.password, branchName: this.branchName, timezone: this.timezone,
      });
      await this.router.navigateByUrl('/dashboard');
    } catch (err) {
      this.error.set(errorMessage(err));
      this.errors.set(fieldErrors(err));
    } finally {
      this.busy.set(false);
    }
  }
}
