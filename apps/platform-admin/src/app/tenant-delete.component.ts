import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { IconComponent, SheetComponent } from '@dinecore/ui';
import { ToastService, errorMessage } from '@dinecore/web-core';
import { PlatformApi, saveToComputer, sha256Hex, type TenantDetail } from './platform-api';

type Step = 'idle' | 'backup' | 'saving' | 'deleting';
const STEP_LABEL: Record<Step, string> = {
  idle: 'Download backup and delete',
  backup: 'Taking the backup…',
  saving: 'Saving the backup…',
  deleting: 'Deleting…',
};

/**
 * Deleting a restaurant that has left, with everything it holds. One confirmation
 * (its name and your password); its backup file downloads to this computer first,
 * and the server deletes only once the file has arrived whole.
 */
@Component({
  selector: 'dc-tenant-delete',
  imports: [FormsModule, DatePipe, IconComponent, SheetComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="pa-section pa-section--danger">
      <h3><dc-icon name="trash" [size]="16" />Delete this restaurant for good</h3>
      @if (tenant().deletion; as d) {
        <p class="dc-alert" role="status">A delete was started on {{ d.at | date: 'd MMM, HH:mm' }} and not finished, so {{ tenant().name }} is closed.
          Finish it, or keep the restaurant (it opens again as {{ d.statusBefore }}).</p>
        <div class="pa-row">
          <button class="dc-btn dc-btn--danger" type="button" [disabled]="busy()" (click)="open()"><dc-icon name="trash" [size]="16" />Finish deleting…</button>
          <button class="dc-btn" type="button" [disabled]="busy()" (click)="keep()"><dc-icon name="undo" [size]="16" />Keep the restaurant</button>
        </div>
      } @else {
        <p class="pa-small">For a restaurant that is no longer with you. Its menu, orders, bills, payments, staff, reviews and photos are removed from the database
          to free the space. A complete backup downloads to this computer first, and it can be brought back any time from Backups.</p>
        <div class="pa-row"><button class="dc-btn dc-btn--danger" type="button" (click)="open()"><dc-icon name="trash" [size]="16" />Delete restaurant…</button></div>
      }
    </section>

    <dc-sheet [open]="asking()" label="Delete restaurant" (closed)="close()">
      @if (asking()) {
        <form class="ask" (ngSubmit)="run()">
          <h2>Delete {{ tenant().name }} for good?</h2>
          <p>Everything about it is removed: menu and photos, orders, bills and payments, staff and their pay, guests' reviews and the audit log.
            Staff are signed out at once.</p>
          <p class="safe"><dc-icon name="download" [size]="16" /><span><strong>First, its backup downloads to this computer.</strong> Nothing is deleted until the file
            has arrived complete. To bring the restaurant back, upload that file in <strong>Backups → Restore from a file</strong>.</span></p>
          @if (error()) { <p class="dc-alert" role="alert">{{ error() }}</p> }
          <label class="dc-field"><span>Type <strong>{{ tenant().name }}</strong> to confirm</span>
            <input class="dc-input" name="typed" [(ngModel)]="typed" autocomplete="off" spellcheck="false" [disabled]="busy()" />
          </label>
          <label class="dc-field"><span>Your password</span>
            <input class="dc-input" type="password" name="password" [(ngModel)]="password" autocomplete="current-password" [disabled]="busy()" />
          </label>
          <div class="pa-row pa-row--end">
            <button class="dc-btn" type="button" [disabled]="busy()" (click)="close()">Cancel</button>
            <button class="dc-btn dc-btn--danger" type="submit" [disabled]="busy() || !matches() || !password()">
              <dc-icon name="trash" [size]="16" />{{ started() && step() === 'idle' ? 'Try again' : stepLabel() }}</button>
          </div>
          @if (started() && !busy()) {
            <p class="pa-small">The restaurant is closed while this is unfinished. <button type="button" class="link" (click)="keep()">Keep the restaurant instead</button></p>
          }
        </form>
      }
    </dc-sheet>
  `,
  styles: `
    :host { display: contents; }
    .ask { display: flex; flex-direction: column; gap: var(--dc-space-4); padding: 32px 28px 28px;
      h2 { padding-right: 44px; font-size: var(--dc-text-xl); } p { margin: 0; font-size: var(--dc-text-sm); color: var(--dc-text-muted); } }
    .safe { display: flex; gap: 10px; padding: 12px 14px; border-radius: var(--dc-radius-md); border: 1px solid var(--dc-border); background: var(--dc-surface-2);
      dc-icon { flex: none; margin-top: 2px; color: var(--dc-success); } }
    .link { min-height: 44px; padding: 0 4px; border: 0; background: none; color: var(--dc-text); font: inherit; font-weight: 700; text-decoration: underline; cursor: pointer; }
  `,
})
export class TenantDeleteComponent {
  private readonly api = inject(PlatformApi);
  private readonly toast = inject(ToastService);

  readonly tenant = input.required<TenantDetail>();
  /** Gone: close the restaurant's page. */
  readonly deleted = output<void>();
  /** Closed or opened again: reload it. */
  readonly changed = output<void>();

  protected readonly asking = signal(false);
  protected readonly typed = signal('');
  protected readonly password = signal('');
  protected readonly error = signal('');
  protected readonly step = signal<Step>('idle');
  /** The restaurant was closed by this attempt (or an earlier one). */
  protected readonly started = signal(false);
  protected readonly busy = computed(() => this.step() !== 'idle');
  protected readonly stepLabel = computed(() => STEP_LABEL[this.step()]);
  protected readonly matches = computed(() => this.typed().trim().toLowerCase() === this.tenant().name.trim().toLowerCase());

  protected open() {
    this.typed.set('');
    this.password.set('');
    this.error.set('');
    this.started.set(!!this.tenant().deletion);
    this.asking.set(true);
  }

  protected close() {
    if (this.busy()) return;
    this.asking.set(false);
    this.password.set('');
    if (this.started()) this.changed.emit();
  }

  protected async run() {
    if (this.busy() || !this.matches()) return;
    const t = this.tenant();
    this.error.set('');
    this.step.set('backup');
    try {
      const file = await this.api.startTenantDelete(t.id, this.typed().trim(), this.password());
      this.started.set(true);
      this.step.set('saving');
      saveToComputer(file.blob, file.fileName);
      const sha = await sha256Hex(file.blob);
      if (sha !== file.headers.get('X-Backup-Sha256')) {
        throw new Error('The backup file did not arrive complete, so nothing was deleted. Try again.');
      }
      this.step.set('deleting');
      const out = await this.api.finishTenantDelete(t.id, sha);
      this.asking.set(false);
      this.toast.show(`${out.name} was deleted (${out.rows.toLocaleString()} rows). Its backup is in your downloads: ${file.fileName}`, 'success', 12000);
      this.deleted.emit();
    } catch (err) {
      this.error.set(errorMessage(err, err instanceof Error ? err.message : undefined));
    } finally {
      this.step.set('idle');
      this.password.set('');
    }
  }

  protected async keep() {
    this.step.set('deleting');
    try {
      await this.api.cancelTenantDelete(this.tenant().id);
      this.asking.set(false);
      this.started.set(false);
      this.toast.success(`${this.tenant().name} is open again.`);
      this.changed.emit();
    } catch (err) {
      this.error.set(errorMessage(err));
      this.toast.error(errorMessage(err));
    } finally {
      this.step.set('idle');
    }
  }
}
