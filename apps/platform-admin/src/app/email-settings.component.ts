import { ChangeDetectionStrategy, Component, OnInit, inject, input, output, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { IconComponent } from '@dinecore/ui';
import { ToastService, errorCode, errorMessage, fieldErrors } from '@dinecore/web-core';
import { PlatformApi, type EmailProvider, type EmailSettings } from './platform-api';

const PROVIDERS: { id: EmailProvider; name: string; help: string }[] = [
  { id: 'brevo', name: 'Brevo', help: 'Free plan: 300 emails a day. Paste an API key (xkeysib-…).' },
  { id: 'sendgrid', name: 'SendGrid', help: 'Twilio SendGrid. Paste an API key (SG.…) with Mail Send access.' },
  { id: 'smtp', name: 'SMTP', help: 'Any mail server. Works free with Gmail, Outlook or Zoho app passwords.' },
];

/** Restaurant's own email provider (staff invitations go out from their address). Secrets are write-only. */
@Component({
  selector: 'dc-email-settings',
  imports: [FormsModule, IconComponent, DatePipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <form class="pa-section" (ngSubmit)="save()" #f="ngForm">
      <h3><dc-icon name="mail" [size]="16" />Email provider</h3>
      <p class="pa-small">
        Staff invitations for this restaurant are sent through this provider, from the restaurant's own address. If it fails, or nothing is set up,
        DineCore's mail server is used instead.
      </p>

      <div class="pa-segment" role="radiogroup" aria-label="Provider">
        @for (p of providers; track p.id) {
          <label><input type="radio" name="provider" [value]="p.id" [(ngModel)]="m.provider" /><strong>{{ p.name }}</strong><span>{{ p.help }}</span></label>
        }
      </div>

      <div class="dc-form-grid">
        <label class="dc-field"><span>From email</span>
          <input class="dc-input" type="email" name="fromEmail" required [(ngModel)]="m.fromEmail" placeholder="hello@restaurant.com"
                 [attr.aria-invalid]="!!errors()['fromEmail']" />
          <small>Must be a sender verified with the provider.</small>
          @if (errors()['fromEmail']; as e) { <span class="dc-error">{{ e }}</span> }
        </label>
        <label class="dc-field"><span>From name</span>
          <input class="dc-input" name="fromName" required maxlength="120" [(ngModel)]="m.fromName" />
        </label>
        <label class="dc-field"><span>Reply-to (optional)</span>
          <input class="dc-input" type="email" name="replyTo" [(ngModel)]="m.replyTo" />
        </label>
      </div>

      @if (m.provider === 'smtp') {
        <div class="dc-form-grid">
          <label class="dc-field"><span>SMTP host</span>
            <input class="dc-input pa-mono" name="smtpHost" required [(ngModel)]="m.smtpHost" placeholder="smtp.gmail.com"
                   [attr.aria-invalid]="!!errors()['smtpHost']" />
            @if (errors()['smtpHost']; as e) { <span class="dc-error">{{ e }}</span> }
          </label>
          <label class="dc-field"><span>Port</span>
            <input class="dc-input pa-mono" type="number" name="smtpPort" required min="1" max="65535" [(ngModel)]="m.smtpPort" />
            <small>587 (STARTTLS) or 465 (SSL).</small>
          </label>
          <label class="dc-field"><span>Username</span>
            <input class="dc-input" name="smtpUser" [(ngModel)]="m.smtpUser" autocomplete="off" placeholder="Usually the email address" />
          </label>
        </div>
        <label class="dc-check"><input type="checkbox" name="smtpSecure" [(ngModel)]="m.smtpSecure" />Use SSL from the start (port 465)</label>
      }

      <label class="dc-field"><span>{{ m.provider === 'smtp' ? 'SMTP password' : 'API key' }}</span>
        <input class="dc-input pa-mono" type="password" name="secret" [(ngModel)]="secret" autocomplete="new-password"
               [required]="needsSecret()" [placeholder]="secretPlaceholder()" [attr.aria-invalid]="!!errors()['secret']" />
        <small>Stored encrypted. It can be replaced but never viewed again.</small>
        @if (errors()['secret']; as e) { <span class="dc-error">{{ e }}</span> }
      </label>

      <div class="pa-row">
        <label class="pa-switch"><input type="checkbox" role="switch" name="isEnabled" [(ngModel)]="m.isEnabled" />Use this provider</label>
        <span class="pa-spacer"></span>
        <button class="dc-btn dc-btn--primary" type="submit" [disabled]="busy() || f.invalid"><dc-icon name="save" [size]="16" />Save settings</button>
        @if (settings()) {
          <button class="dc-btn dc-btn--ghost" type="button" [disabled]="busy()" (click)="confirmRemove.set(true)"><dc-icon name="trash" [size]="16" />Remove</button>
        }
      </div>
      @if (confirmRemove()) {
        <div class="pa-confirm pa-confirm--danger">
          <strong>Remove the email provider? Invitations will be sent from DineCore's address again.</strong>
          <div class="pa-row">
            <button class="dc-btn dc-btn--danger" type="button" [disabled]="busy()" (click)="remove()">Remove settings</button>
            <button class="dc-btn dc-btn--ghost" type="button" (click)="confirmRemove.set(false)">Keep</button>
          </div>
        </div>
      }
    </form>

    @if (settings(); as s) {
      <form class="pa-section" (ngSubmit)="test()">
        <h3><dc-icon name="send" [size]="16" />Send a test email</h3>
        @if (s.lastTestAt) {
          <p class="status" [class.ok]="s.lastTestOk" [class.bad]="!s.lastTestOk">
            <dc-icon [name]="s.lastTestOk ? 'checkCircle' : 'warning'" [size]="16" />
            Last test {{ s.lastTestAt | date: 'medium' }}: {{ s.lastTestOk ? 'delivered to ' + s.provider : s.lastError }}
          </p>
        } @else {
          <p class="pa-small">Not tested since the last change. Send a test before relying on it.</p>
        }
        <div class="pa-row">
          <label class="dc-field grow"><span class="dc-sr-only">Recipient</span>
            <input class="dc-input" type="email" name="testTo" required [(ngModel)]="testTo" placeholder="you@example.com" />
          </label>
          <button class="dc-btn" type="submit" [disabled]="busy() || !testTo"><dc-icon name="send" [size]="16" />{{ testing() ? 'Sending…' : 'Send test' }}</button>
        </div>
        @if (testResult(); as r) {
          <p class="status" [class.ok]="r.ok" [class.bad]="!r.ok" role="status">
            <dc-icon [name]="r.ok ? 'checkCircle' : 'warning'" [size]="16" />{{ r.ok ? 'Sent. Check the inbox (and spam folder).' : r.error }}
          </p>
        }
      </form>
    }
  `,
  styles: `
    :host { display: grid; gap: var(--dc-space-4); align-items: start; }
    @media (min-width: 1100px) { :host { grid-template-columns: minmax(0, 5fr) minmax(0, 2fr); } }
    :host > :only-child { grid-column: 1 / -1; }
    .grow { flex: 1 1 220px; }
    .status { display: flex; align-items: flex-start; gap: 8px; margin: 0; font-size: var(--dc-text-sm); overflow-wrap: anywhere; }
    .status dc-icon { flex: none; margin-top: 2px; }
    .ok { color: var(--dc-success); }
    .bad { color: var(--dc-danger); }
  `,
})
export class EmailSettingsComponent implements OnInit {
  private readonly api = inject(PlatformApi);
  private readonly toast = inject(ToastService);
  readonly tenantId = input.required<string>();
  readonly tenantName = input.required<string>();
  readonly settings = input<EmailSettings | null>(null);
  readonly defaultTestTo = input<string>('');
  readonly changed = output<void>();

  protected readonly providers = PROVIDERS;
  protected readonly busy = signal(false);
  protected readonly testing = signal(false);
  protected readonly confirmRemove = signal(false);
  protected readonly errors = signal<Record<string, string>>({});
  protected readonly testResult = signal<{ ok: boolean; error: string | null } | null>(null);
  protected secret = '';
  protected testTo = '';
  protected m = {
    provider: 'brevo' as EmailProvider, fromEmail: '', fromName: '', replyTo: '',
    smtpHost: '', smtpPort: 587 as number | null, smtpUser: '', smtpSecure: false, isEnabled: true,
  };

  ngOnInit() {
    const s = this.settings();
    this.testTo = this.defaultTestTo();
    if (s) {
      this.m = {
        provider: s.provider, fromEmail: s.fromEmail, fromName: s.fromName, replyTo: s.replyTo ?? '',
        smtpHost: s.smtpHost ?? '', smtpPort: s.smtpPort ?? 587, smtpUser: s.smtpUser ?? '', smtpSecure: s.smtpSecure, isEnabled: s.isEnabled,
      };
    } else {
      this.m.fromName = this.tenantName();
    }
  }

  /** A new key is required when nothing is stored yet or the provider changes. */
  protected needsSecret() {
    const s = this.settings();
    return !s || s.provider !== this.m.provider;
  }

  protected secretPlaceholder() {
    const s = this.settings();
    if (s && !this.needsSecret()) return `Ending …${s.secretHint}. Leave blank to keep`;
    return this.m.provider === 'smtp' ? 'App password' : 'Paste the API key';
  }

  protected async save() {
    this.busy.set(true);
    this.errors.set({});
    try {
      const smtp = this.m.provider === 'smtp';
      await this.api.saveEmail(this.tenantId(), {
        provider: this.m.provider,
        fromEmail: this.m.fromEmail,
        fromName: this.m.fromName,
        replyTo: this.m.replyTo.trim() || null,
        secret: this.secret.trim() || null,
        smtpHost: smtp ? this.m.smtpHost.trim() : null,
        smtpPort: smtp ? Number(this.m.smtpPort) : null,
        smtpSecure: smtp && this.m.smtpSecure,
        smtpUser: smtp ? this.m.smtpUser.trim() || null : null,
        isEnabled: this.m.isEnabled,
      });
      this.secret = '';
      this.testResult.set(null);
      this.toast.success('Email settings saved. Send a test to confirm they work.');
      this.changed.emit();
    } catch (err) {
      const fields = fieldErrors(err);
      if (errorCode(err) === 'secret') fields['secret'] = errorMessage(err);
      this.errors.set(fields);
      this.toast.error(errorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }

  protected async remove() {
    this.busy.set(true);
    try {
      await this.api.removeEmail(this.tenantId());
      this.confirmRemove.set(false);
      this.toast.success('Email provider removed');
      this.changed.emit();
    } catch (err) {
      this.toast.error(errorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }

  protected async test() {
    this.busy.set(true);
    this.testing.set(true);
    try {
      this.testResult.set(await this.api.testEmail(this.tenantId(), this.testTo.trim()));
      this.changed.emit();
    } catch (err) {
      this.toast.error(errorMessage(err));
    } finally {
      this.busy.set(false);
      this.testing.set(false);
    }
  }
}
