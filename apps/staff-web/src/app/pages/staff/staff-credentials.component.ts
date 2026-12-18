import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import type { TemporaryCredentials } from '@dinecore/contracts';
import { IconComponent } from '@dinecore/ui';
import { ToastService } from '@dinecore/web-core';

/** One-time display of a temporary password: it cannot be shown again once closed. */
@Component({
  selector: 'dc-staff-credentials',
  imports: [IconComponent, DatePipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <p class="dc-muted">Shown once. Copy it now and give it to {{ name() }}: it can't be shown again.</p>
    <dl class="kv">
      <dt>Email (sign-in)</dt><dd class="dc-mono">{{ credentials().email }}</dd>
      <dt>Temporary password</dt>
      <dd class="pw">
        <code>{{ credentials().tempPassword }}</code>
        <button type="button" class="dc-btn dc-btn--sm" (click)="copy(credentials().tempPassword, 'Password')" aria-label="Copy temporary password">
          <dc-icon name="copy" [size]="15" />{{ copied() === 'Password' ? 'Copied' : 'Copy' }}</button>
      </dd>
      <dt>Sign in at</dt><dd class="dc-mono">{{ credentials().loginUrl }}</dd>
      <dt>Valid until</dt><dd>{{ credentials().expiresAt | date: 'medium' }}</dd>
    </dl>
    <p class="note" [class.ok]="emailed()">
      <dc-icon [name]="emailed() ? 'mail' : 'info'" [size]="16" />
      @if (emailed()) { Also emailed to {{ credentials().email }}. } @else { Not emailed: hand it over yourself. }
    </p>
    <p class="dc-faint">They must choose their own password the first time they sign in.</p>
    <button type="button" class="dc-btn" (click)="copy(message(), 'Message')">
      <dc-icon name="copy" [size]="16" />{{ copied() === 'Message' ? 'Message copied' : 'Copy message to send' }}</button>
  `,
  styles: `
    :host { display: flex; flex-direction: column; gap: var(--dc-space-3); }
    .kv { display: grid; grid-template-columns: max-content 1fr; gap: 8px 16px; margin: 0; align-items: center;
      dt { color: var(--dc-text-faint); font-size: var(--dc-text-sm); } dd { margin: 0; min-width: 0; overflow-wrap: anywhere; } }
    .pw { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
    code { font: 800 var(--dc-text-lg) var(--dc-font-mono, ui-monospace, monospace); letter-spacing: 0.06em; padding: 6px 12px;
      border-radius: var(--dc-radius-sm); background: var(--dc-surface-3); border: 1px dashed var(--dc-border-strong); user-select: all; }
    .note { display: flex; align-items: center; gap: 8px; margin: 0; font-size: var(--dc-text-sm); color: var(--dc-warning); }
    .note.ok { color: var(--dc-success); }
    button { align-self: flex-start; }
    @media (max-width: 480px) { .kv { grid-template-columns: 1fr; gap: 2px; dd { margin-bottom: 8px; } } }
  `,
})
export class StaffCredentialsComponent {
  private readonly toast = inject(ToastService);
  readonly credentials = input.required<TemporaryCredentials>();
  readonly name = input.required<string>();
  readonly restaurant = input('');
  readonly emailed = input(false);
  protected readonly copied = signal<string | null>(null);

  protected readonly message = computed(() => {
    const c = this.credentials();
    const until = new Date(c.expiresAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    return [
      `Your sign-in for ${this.restaurant() || 'the restaurant'}:`,
      `Email: ${c.email}`,
      `Temporary password: ${c.tempPassword}`,
      `Sign in at: ${c.loginUrl}`,
      `You will choose your own password when you first sign in. This one works until ${until}.`,
    ].join('\n');
  });

  protected async copy(text: string, what: string) {
    try {
      await navigator.clipboard.writeText(text);
      this.copied.set(what);
      setTimeout(() => this.copied.set(null), 2500);
    } catch {
      this.toast.error('Could not copy: select the text and copy it yourself.');
    }
  }
}
