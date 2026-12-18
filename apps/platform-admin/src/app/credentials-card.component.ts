import { ChangeDetectionStrategy, Component, inject, input, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { IconComponent } from '@dinecore/ui';
import { ToastService } from '@dinecore/web-core';
import { credentialsMessage, type Credentials } from './platform-api';

/** One-time display of a temporary password. It is never shown again after this card closes. */
@Component({
  selector: 'dc-credentials-card',
  imports: [IconComponent, DatePipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="cred dc-aurora-border" aria-live="polite">
      <header>
        <span class="dc-icon-tile dc-icon-tile--success"><dc-icon name="key" [size]="20" /></span>
        <div>
          <strong>{{ title() }}</strong>
          <p class="pa-small">Shown once. Copy it now: the password is not stored in readable form and can't be shown again.</p>
        </div>
      </header>

      <dl class="pa-kv">
        <dt>Restaurant</dt><dd>{{ restaurant() }}</dd>
        <dt>Email</dt><dd class="pa-mono">{{ credentials().email }}</dd>
        <dt>Temporary password</dt>
        <dd class="pw">
          <code class="pa-mono">{{ credentials().tempPassword }}</code>
          <button type="button" class="dc-btn dc-btn--sm" (click)="copy(credentials().tempPassword, 'Password')"
                  aria-label="Copy temporary password"><dc-icon name="copy" [size]="15" />{{ copied() === 'Password' ? 'Copied' : 'Copy' }}</button>
        </dd>
        <dt>Sign in at</dt><dd><a [href]="credentials().loginUrl" target="_blank" rel="noopener">{{ credentials().loginUrl }}</a></dd>
        <dt>Valid until</dt><dd>{{ credentials().expiresAt | date: 'medium' }}</dd>
      </dl>

      <p class="note" [class.ok]="emailed()">
        <dc-icon [name]="emailed() ? 'mail' : 'info'" [size]="16" />
        @if (emailed()) { The login details were also emailed to {{ credentials().email }}. }
        @else { Not emailed. Share the message below with the client yourself. }
      </p>
      <p class="pa-small">The owner must choose their own password the first time they sign in. Unused temporary passwords stop working after the date above.</p>

      <div class="pa-row">
        <button type="button" class="dc-btn dc-btn--primary" (click)="copy(message(), 'Message')">
          <dc-icon name="copy" [size]="16" />{{ copied() === 'Message' ? 'Message copied' : 'Copy message for client' }}
        </button>
      </div>
    </section>
  `,
  styles: `
    .cred { display: flex; flex-direction: column; gap: var(--dc-space-3); padding: var(--dc-space-5); border-radius: var(--dc-radius-lg); background: var(--dc-glass); }
    header { display: flex; gap: 12px; align-items: flex-start; strong { font-size: var(--dc-text-lg); } }
    .pw { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
    code { font-size: var(--dc-text-lg); font-weight: 800; letter-spacing: 0.06em; padding: 6px 12px; border-radius: var(--dc-radius-sm); background: var(--dc-surface-3); border: 1px dashed var(--dc-border-strong); user-select: all; }
    a { color: var(--dc-brand-2); }
    .note { display: flex; align-items: center; gap: 8px; margin: 0; font-size: var(--dc-text-sm); color: var(--dc-warning); }
    .note.ok { color: var(--dc-success); }
  `,
})
export class CredentialsCardComponent {
  private readonly toast = inject(ToastService);
  readonly credentials = input.required<Credentials>();
  readonly restaurant = input.required<string>();
  readonly emailed = input(false);
  readonly title = input('Login details');
  protected readonly copied = signal<string | null>(null);

  protected message() {
    return credentialsMessage(this.credentials(), this.restaurant());
  }

  protected async copy(text: string, what: string) {
    try {
      await navigator.clipboard.writeText(text);
      this.copied.set(what);
      setTimeout(() => this.copied.set(null), 2500);
    } catch {
      this.toast.error('Could not copy. Select the text and copy it manually.');
    }
  }
}
