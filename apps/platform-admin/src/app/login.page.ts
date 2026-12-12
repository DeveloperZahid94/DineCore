import { ChangeDetectionStrategy, ChangeDetectorRef, Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { errorMessage } from '@dinecore/web-core';
import { AuroraComponent, IconComponent } from '@dinecore/ui';
import { PlatformAuth } from './platform-auth';

declare const ngDevMode: unknown;
/**
 * DEVELOPMENT ONLY: the demo platform admin created by `npm run seed:demo`
 * (or `node tools/platform/create-admin.mjs --demo`). Production builds replace
 * ngDevMode with false, which removes these values from the bundle.
 */
const DEMO_ADMIN =
  typeof ngDevMode === 'undefined' || ngDevMode
    ? { email: 'ops@dinecore.demo', password: 'demo-password-123', totpSecret: 'DINECOREDEMOPLATFORMTOTPSECRETKY' }
    : null;

@Component({
  selector: 'dc-login',
  imports: [FormsModule, AuroraComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <main class="wrap">
      <dc-aurora class="bg" [colors]="['#7c5cff', '#22d3ee', '#ff7a2f']" [intensity]="0.85" />
      <div class="grid dc-grid-bg" aria-hidden="true"></div>
      <form class="card dc-aurora-border" (ngSubmit)="submit()" #f="ngForm">
        <span class="mark" aria-hidden="true"><dc-icon name="shield" [size]="26" /></span>
        <h1>DineCore Platform</h1>
        <p class="sub"><dc-icon name="lock" [size]="14" />Restricted area. All access is audited.</p>
        @if (error()) { <p class="dc-alert" role="alert">{{ error() }}</p> }
        <label class="dc-field"><span>Email</span>
          <input class="dc-input" type="email" name="email" [(ngModel)]="email" required autocomplete="username" />
        </label>
        <label class="dc-field"><span>Password</span>
          <input class="dc-input" type="password" name="password" [(ngModel)]="password" required autocomplete="current-password" />
        </label>
        <label class="dc-field"><span><dc-icon name="shield" [size]="12" /> Authenticator code</span>
          <input class="dc-input code" name="totp" [(ngModel)]="totp" required pattern="\\d{6}" inputmode="numeric" maxlength="6"
                 autocomplete="one-time-code" placeholder="123456" />
        </label>
        <button class="dc-btn dc-btn--primary dc-btn--lg dc-btn--block" type="submit" [disabled]="busy() || !f.valid">
          <dc-icon name="lock" [size]="18" />{{ busy() ? 'Verifying…' : 'Sign in securely' }}
        </button>
        @if (demo) {
          <div class="demo">
            <p class="demo-title">Demo admin <span>development only</span></p>
            <button type="button" class="demo-btn" (click)="useDemo()"><dc-icon name="zap" [size]="15" />Fill in demo admin (with current code)</button>
            <p class="demo-hint">Run <code>npm run seed:demo</code> first. The code changes every 30 seconds — click again if it expires.</p>
          </div>
        }
      </form>
    </main>
  `,
  styles: `
    .wrap { position: relative; display: grid; place-items: center; min-height: 100dvh; padding: var(--dc-gutter); overflow: hidden; }
    .bg { position: fixed; }
    .grid { position: fixed; inset: 0; pointer-events: none; }
    .card { position: relative; z-index: 1; display: flex; flex-direction: column; gap: 16px; width: min(420px, 100%); padding: 34px;
      border-radius: 28px; border: 1px solid var(--dc-border); background: var(--dc-glass-strong);
      backdrop-filter: var(--dc-blur); box-shadow: var(--dc-highlight), var(--dc-shadow-lg), 0 0 120px -40px #7c5cff;
      animation: dc-rise 800ms var(--dc-ease-out) both; }
    .mark { display: grid; place-items: center; width: 56px; height: 56px; border-radius: 18px; background: var(--dc-ai); color: #0b0a09;
      box-shadow: inset 0 1px 0 rgb(255 255 255 / 0.5), var(--dc-glow-violet); }
    h1 { font-size: var(--dc-text-2xl); letter-spacing: -0.02em; }
    .sub { display: flex; align-items: center; gap: 6px; color: var(--dc-text-muted); margin-top: -8px; font-size: var(--dc-text-sm); }
    .dc-field > span { display: inline-flex; align-items: center; gap: 4px; }
    .demo { padding: 14px; border-radius: var(--dc-radius-md); border: 1px dashed color-mix(in oklab, var(--dc-warning) 55%, transparent);
      background: color-mix(in oklab, var(--dc-warning) 6%, transparent); display: flex; flex-direction: column; gap: 10px; }
    .demo-title { display: flex; justify-content: space-between; align-items: center; font-size: var(--dc-text-sm); font-weight: 800;
      span { padding: 2px 8px; border-radius: var(--dc-radius-pill); font-size: 0.66rem; letter-spacing: 0.06em; text-transform: uppercase;
        color: var(--dc-warning); background: color-mix(in oklab, var(--dc-warning) 14%, transparent); } }
    .demo-btn { display: inline-flex; align-items: center; justify-content: center; gap: 8px; min-height: 40px; border-radius: var(--dc-radius-pill); border: 1px solid var(--dc-border-strong); background: var(--dc-surface-2);
      font-weight: 700; font-size: var(--dc-text-sm); &:hover { border-color: #a78bfa; } }
    .demo-hint { font-size: var(--dc-text-xs); color: var(--dc-text-faint); code { color: var(--dc-text-muted); } }
    .code { letter-spacing: 0.4em; font-size: 1.25rem; text-align: center; font-variant-numeric: tabular-nums; }
  `,
})
export class LoginPage {
  private readonly auth = inject(PlatformAuth);
  private readonly router = inject(Router);
  private readonly cdr = inject(ChangeDetectorRef);
  protected email = '';
  protected password = '';
  protected totp = '';
  protected readonly demo = DEMO_ADMIN;
  protected readonly busy = signal(false);
  protected readonly error = signal('');

  protected async useDemo() {
    if (!DEMO_ADMIN) return;
    // Loaded on demand and only in development builds.
    const { generate } = await import('otplib');
    this.email = DEMO_ADMIN.email;
    this.password = DEMO_ADMIN.password;
    this.totp = await generate({ secret: DEMO_ADMIN.totpSecret });
    this.error.set('');
    this.cdr.markForCheck(); // zoneless: values set after an await need an explicit refresh
  }

  protected async submit() {
    this.busy.set(true);
    this.error.set('');
    try {
      await this.auth.login(this.email, this.password, this.totp);
      await this.router.navigateByUrl('/');
    } catch (err) {
      this.error.set(errorMessage(err));
      this.totp = '';
    } finally {
      this.busy.set(false);
    }
  }
}
