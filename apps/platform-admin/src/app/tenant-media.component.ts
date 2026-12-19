import { ChangeDetectionStrategy, Component, OnInit, computed, inject, input, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { IconComponent, SheetComponent } from '@dinecore/ui';
import { API_URL, ToastService, errorMessage } from '@dinecore/web-core';
import { PlatformApi, type MediaAutoMode, type MediaCheck, type TenantMedia } from './platform-api';

const MB = 1024 * 1024;
const AUTO_LABEL: Record<MediaAutoMode, string> = {
  off: 'off',
  report: 'report only (nothing is deleted)',
  on: 'on, once a day',
};

/**
 * One restaurant's photos and 3D models: how much they use of the plan's limit, and a
 * clean-up of the files nothing uses any more. Check first (nothing is deleted), then
 * delete exactly what was shown, with the admin's password.
 */
@Component({
  selector: 'dc-tenant-media',
  imports: [FormsModule, DatePipe, IconComponent, SheetComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="pa-section">
      <h3><dc-icon name="image" [size]="16" />Photos and 3D models</h3>
      @if (data(); as d) {
        <div class="pa-meter">
          <span>Storage</span><span class="dc-mono">{{ mb(d.usage.bytes) }} / {{ d.limitMb }} MB</span>
          <div class="bar"><span [style.width.%]="usedPct()" [class.hot]="usedPct() >= 90"></span></div>
        </div>
        <p class="pa-small">{{ d.usage.files }} file{{ d.usage.files === 1 ? '' : 's' }} on the server.
          @if (usedPct() >= 100) { <strong>Full: staff cannot upload more until files are removed or the plan's limit is raised.</strong> }
          The limit comes from the plan (Plans tab).</p>
        <dl class="pa-kv">
          <dt>Last clean-up</dt>
          <dd>
            @if (d.lastCleanup; as c) {
              {{ c.at | date: 'd MMM y, HH:mm' }}: {{ c.files }} file{{ c.files === 1 ? '' : 's' }}, {{ mb(c.bytes) }} MB,
              {{ c.trigger === 'automatic' ? 'automatic' : 'by ' + (c.by ?? 'an admin') }}
            } @else { never }
          </dd>
          <dt>Automatic clean-up</dt>
          <dd>{{ autoLabel[d.settings.autoMode] }} <span class="dc-faint">(for every restaurant: Backups tab)</span></dd>
        </dl>
      } @else if (loadError()) {
        <p class="dc-alert" role="alert">{{ loadError() }}</p>
      } @else {
        <div class="dc-skeleton" style="height: 96px"></div>
      }
    </section>

    <section class="pa-section">
      <h3><dc-icon name="search" [size]="16" />Clean up unused files</h3>
      <p class="pa-small">Finds photos and 3D models that nothing uses any more: replaced photos, and uploads whose form was never saved.
        Kept always: anything a dish (also an archived one), a payment QR code or the logo uses, anything a stored backup mentions,
        and anything uploaded in the last 24 hours. Checking deletes nothing.</p>
      <div class="pa-row">
        <button class="dc-btn" type="button" [disabled]="busy()" (click)="check()"><dc-icon name="search" [size]="16" />{{ checking() ? 'Checking…' : 'Check for unused files' }}</button>
      </div>
      @if (result(); as r) {
        @if (r.unusedFiles === 0) {
          <p class="dc-alert dc-alert--success" role="status">Nothing to clean up: every file is in use
            @if (r.recent) { (and {{ r.recent }} recent upload{{ r.recent === 1 ? '' : 's' }} not in use yet, kept until tomorrow) }.</p>
        } @else {
          <p class="dc-alert" role="status"><strong>{{ r.unusedFiles }} of {{ r.total.files }} files ({{ mb(r.unusedBytes) }} MB) are not used by anything</strong>
            and can be deleted.@if (r.recent) { {{ r.recent }} more are too recent and are kept. }</p>
          <ul class="files">
            @for (f of r.sample; track f.name) {
              <li><a [href]="api + f.url" target="_blank" rel="noopener"><dc-icon name="external" [size]="14" />{{ f.name }}</a>
                <span class="dc-faint">{{ mb(f.bytes) }} MB · {{ f.modifiedAt | date: 'd MMM y' }}</span></li>
            }
            @if (r.unusedFiles > r.sample.length) { <li class="dc-faint">and {{ r.unusedFiles - r.sample.length }} more</li> }
          </ul>
          <div class="pa-row">
            <button class="dc-btn dc-btn--danger" type="button" [disabled]="busy()" (click)="asking.set(true)">
              <dc-icon name="trash" [size]="16" />Delete {{ r.unusedFiles }} unused file{{ r.unusedFiles === 1 ? '' : 's' }}…</button>
          </div>
        }
      }
    </section>

    <dc-sheet [open]="asking()" label="Delete unused files" (closed)="close()">
      @if (asking() && result(); as r) {
        <form class="ask" (ngSubmit)="clean()">
          <h2>Delete {{ r.unusedFiles }} unused file{{ r.unusedFiles === 1 ? '' : 's' }}?</h2>
          <p>{{ mb(r.unusedBytes) }} MB is freed. Nothing in {{ tenantName() }} uses these files, but they cannot be brought back afterwards,
            so download a backup first (Backups tab) if you may need them.</p>
          <p>If anything changed since you checked, nothing is deleted and you are asked to check again.</p>
          @if (error()) { <p class="dc-alert" role="alert">{{ error() }}</p> }
          <label class="dc-field"><span>Your password</span>
            <input class="dc-input" type="password" name="password" [(ngModel)]="password" autocomplete="current-password" [disabled]="busy()" />
          </label>
          <div class="pa-row pa-row--end">
            <button class="dc-btn" type="button" [disabled]="busy()" (click)="close()">Cancel</button>
            <button class="dc-btn dc-btn--danger" type="submit" [disabled]="busy() || !password()">
              <dc-icon name="trash" [size]="16" />{{ busy() ? 'Deleting…' : 'Delete files' }}</button>
          </div>
        </form>
      }
    </dc-sheet>
  `,
  styles: `
    :host { display: contents; }
    .files { display: flex; flex-direction: column; gap: 4px; max-height: 260px; overflow: auto; margin: 0; padding: 0; list-style: none;
      font-size: var(--dc-text-sm);
      li { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 12px; }
      a { display: inline-flex; align-items: center; gap: 6px; min-height: 44px; color: var(--dc-text); font-family: var(--dc-font-mono); font-size: var(--dc-text-xs); } }
    .ask { display: flex; flex-direction: column; gap: var(--dc-space-4); padding: 32px 28px 28px;
      h2 { padding-right: 44px; font-size: var(--dc-text-xl); } p { margin: 0; font-size: var(--dc-text-sm); color: var(--dc-text-muted); } }
  `,
})
export class TenantMediaComponent implements OnInit {
  private readonly platform = inject(PlatformApi);
  private readonly toast = inject(ToastService);
  protected readonly api = inject(API_URL);

  readonly tenantId = input.required<string>();
  readonly tenantName = input.required<string>();

  protected readonly data = signal<TenantMedia | null>(null);
  protected readonly loadError = signal('');
  protected readonly result = signal<MediaCheck | null>(null);
  protected readonly checking = signal(false);
  protected readonly busy = signal(false);
  protected readonly asking = signal(false);
  protected readonly error = signal('');
  protected readonly password = signal('');
  protected readonly autoLabel = AUTO_LABEL;
  protected readonly usedPct = computed(() => {
    const d = this.data();
    return d ? Math.min(100, Math.round((d.usage.bytes / Math.max(d.limitMb * MB, 1)) * 100)) : 0;
  });

  ngOnInit() {
    void this.load();
  }

  protected mb(bytes: number) {
    return (bytes / MB).toFixed(bytes < 10 * MB ? 1 : 0);
  }

  private async load() {
    try {
      this.data.set(await this.platform.tenantMedia(this.tenantId()));
      this.loadError.set('');
    } catch (err) {
      this.loadError.set(errorMessage(err));
    }
  }

  protected async check() {
    this.busy.set(true);
    this.checking.set(true);
    try {
      this.result.set(await this.platform.checkMedia(this.tenantId()));
    } catch (err) {
      this.toast.error(errorMessage(err));
    } finally {
      this.busy.set(false);
      this.checking.set(false);
    }
  }

  protected close() {
    this.asking.set(false);
    this.password.set('');
    this.error.set('');
  }

  protected async clean() {
    const r = this.result();
    if (!r) return;
    this.busy.set(true);
    this.error.set('');
    try {
      const out = await this.platform.cleanMedia(this.tenantId(), r.unusedFiles, this.password());
      this.close();
      this.result.set(null);
      this.toast.success(`${out.deleted.files} unused file${out.deleted.files === 1 ? '' : 's'} deleted, ${this.mb(out.deleted.bytes)} MB freed`);
      await this.load();
    } catch (err) {
      this.error.set(errorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }
}
