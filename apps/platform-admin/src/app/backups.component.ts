import { ChangeDetectionStrategy, Component, OnInit, computed, inject, signal } from '@angular/core';
import { DatePipe, DecimalPipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { IconComponent, PagesComponent, SheetComponent, paged } from '@dinecore/ui';
import { ToastService, errorMessage } from '@dinecore/web-core';
import { PlatformApi, type BackupsOverview, type MediaAutoMode, type MediaSettings, type RestoreResult } from './platform-api';

/**
 * One backup per restaurant: download to this computer, keep in the database, or both on a schedule.
 * A deleted restaurant comes back from its file (Restore from a file).
 */
@Component({
  selector: 'dc-backups',
  imports: [FormsModule, DatePipe, DecimalPipe, IconComponent, SheetComponent, PagesComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (error()) { <p class="dc-alert" role="alert">{{ error() }}</p> }
    @if (data(); as d) {
      <form class="dc-card auto" (ngSubmit)="saveSettings()" #f="ngForm">
        <div class="head">
          <div><h2><dc-icon name="calendarClock" />Automatic backups</h2>
            <p class="dc-faint">Saved in the database, separately for every restaurant. They run while the server is awake.</p></div>
          <label class="switch"><input type="checkbox" name="enabled" [(ngModel)]="enabled" />{{ enabled() ? 'On' : 'Off' }}</label>
        </div>
        <div class="row">
          <label class="dc-field"><span>How often</span>
            <select class="dc-input" name="every" [(ngModel)]="every" [disabled]="!enabled()">
              @for (o of intervals(); track o.hours) { <option [ngValue]="o.hours">{{ o.label }}</option> }
            </select>
          </label>
          <label class="dc-field"><span>Keep per restaurant</span>
            <input class="dc-input" type="number" name="keep" [(ngModel)]="keep" required min="1" max="30" />
          </label>
          <button class="dc-btn dc-btn--primary" type="submit" [disabled]="busy() || !f.valid"><dc-icon name="save" [size]="16" />Save settings</button>
        </div>
        <p class="dc-faint">Database: {{ mb(d.databaseBytes) }} MB, of which backups {{ mb(d.backupBytes) }} MB. Neon's free plan holds 1,000 MB.
          Backups inside the database do not help if the database itself is lost, so download one regularly too.</p>
      </form>

      <form class="dc-card auto" (ngSubmit)="saveMedia()">
        <div class="head">
          <div><h2><dc-icon name="image" />Automatic photo clean-up</h2>
            <p class="dc-faint">Once a day, deletes photos and 3D models that nothing uses any more, in every restaurant. Kept always: anything a dish
              (also an archived one), a payment QR code, a logo or a stored backup uses, and anything uploaded in the last 24 hours.
              A restaurant that would lose more than half its files is skipped and left for a check from its Photos tab.</p></div>
        </div>
        <div class="row">
          <label class="dc-field"><span>Mode</span>
            <select class="dc-input" name="mediaMode" [(ngModel)]="mediaMode">
              <option ngValue="off">Off</option>
              <option ngValue="report">Report only (logs what it would delete)</option>
              <option ngValue="on">On: delete unused files</option>
            </select>
          </label>
          <button class="dc-btn dc-btn--primary" type="submit" [disabled]="busy() || !media()"><dc-icon name="save" [size]="16" />Save</button>
        </div>
        @if (media(); as m) {
          <p class="dc-faint">Last run: {{ m.lastRunAt ? (m.lastRunAt | date: 'd MMM y, HH:mm') : 'not yet' }}. To clean one restaurant now, open it and use its Photos tab.</p>
        }
      </form>

      <form class="dc-card restore" (ngSubmit)="restore()">
        <div><h2><dc-icon name="upload" />Restore from a file</h2>
          <p class="dc-faint">Brings back a deleted restaurant from its backup file (.json.gz), with its staff, orders, bills and photos.
            Only a restaurant that is not here any more can be restored.</p></div>
        @if (restoreError()) { <p class="dc-alert" role="alert">{{ restoreError() }}</p> }
        @if (restored(); as r) {
          <p class="dc-alert dc-alert--success" role="status"><strong>{{ r.name }}</strong> is back as it was on {{ r.takenAt | date: 'd MMM y, HH:mm' }}:
            {{ r.rows | number }} rows and {{ r.files }} photo{{ r.files === 1 ? '' : 's' }}. It is {{ r.status }}; staff sign in with their own passwords.</p>
        }
        <div class="row">
          <label class="dc-field file"><span>Backup file</span>
            <input class="dc-input" type="file" name="file" accept=".gz,.json,application/gzip,application/json" (change)="pick($event)" [disabled]="busy()" />
          </label>
          <label class="dc-field"><span>Your password</span>
            <input class="dc-input" type="password" name="restorePassword" [(ngModel)]="restorePassword" autocomplete="current-password" [disabled]="busy()" />
          </label>
          <button class="dc-btn dc-btn--primary" type="submit" [disabled]="busy() || !file() || !restorePassword()">
            <dc-icon name="upload" [size]="16" />{{ busy() && restoring() ? 'Restoring…' : 'Restore restaurant' }}</button>
        </div>
      </form>

      <section class="dc-card dc-card--flush">
        <div class="filter"><input class="dc-input" type="search" placeholder="Find a restaurant" aria-label="Find a restaurant" [ngModel]="find()" (ngModelChange)="find.set($event)" /></div>
        <div class="dc-table-wrap"><table class="dc-table">
          <thead><tr><th scope="col">Restaurant</th><th scope="col">Stored backups</th><th scope="col" class="act">Back up</th></tr></thead>
          <tbody>
            @for (r of rows.items(); track r.id) {
              <tr>
                <td><strong>{{ r.name }}</strong>@if (r.status !== 'active') { <br /><span class="dc-faint">{{ r.status }}</span> }</td>
                <td>
                  @for (b of r.backups; track b.id) {
                    <button type="button" class="stored" (click)="ask('backups/' + b.id + '/file', r.name)" [title]="'Download this backup of ' + r.name">
                      <dc-icon name="download" [size]="14" />{{ b.at | date: 'd MMM, HH:mm' }}<small>{{ b.automatic ? 'automatic' : 'manual' }} · {{ b.rows | number }} rows</small>
                    </button>
                  } @empty { <span class="dc-faint">None yet</span> }
                </td>
                <td class="act">
                  <button type="button" class="dc-btn dc-btn--sm" [disabled]="busy()" (click)="create(r.id, r.name)"><dc-icon name="database" [size]="14" />Store now</button>
                  <button type="button" class="dc-btn dc-btn--sm dc-btn--primary" [disabled]="busy()" (click)="ask('tenants/' + r.id + '/backup-file', r.name)"><dc-icon name="download" [size]="14" />Download</button>
                </td>
              </tr>
            } @empty { <tr><td colspan="3"><div class="dc-empty"><dc-icon name="search" [size]="32" /><strong>No restaurants found</strong></div></td></tr> }
          </tbody>
        </table></div>
        <dc-pages [of]="rows" label="Restaurant pages" />
      </section>
    }

    <dc-sheet [open]="!!target()" label="Download backup" (closed)="target.set(null)">
      @if (target(); as t) {
        <form class="ask" (ngSubmit)="download()">
          <p>The file holds everything about <strong>{{ t.name }}</strong>, including guests' phone numbers, staff pay and scrambled passwords. Keep it somewhere private.</p>
          @if (askError()) { <p class="dc-alert" role="alert">{{ askError() }}</p> }
          <label class="dc-field"><span>Your password</span>
            <input class="dc-input" type="password" name="password" [(ngModel)]="password" required autocomplete="current-password" />
          </label>
          <button class="dc-btn dc-btn--primary dc-btn--block" type="submit" [disabled]="busy() || !password()">
            <dc-icon name="download" [size]="16" />{{ busy() ? 'Preparing…' : 'Download to this computer' }}
          </button>
        </form>
      }
    </dc-sheet>
  `,
  styles: `
    :host { display: flex; flex-direction: column; gap: var(--dc-space-4); }
    .auto, .ask, .restore { display: flex; flex-direction: column; gap: var(--dc-space-4); }
    .row .file { flex: 1 1 280px; }
    .ask { padding: 32px 28px 28px; p:first-child { padding-right: 44px; } }
    .head { display: flex; align-items: start; justify-content: space-between; gap: 16px; }
    h2 { display: flex; align-items: center; gap: 8px; margin: 0 0 4px; font-family: var(--dc-font-sans); font-size: var(--dc-text-lg); font-weight: 800; dc-icon { color: var(--dc-brand-2); } }
    p { margin: 0; font-size: var(--dc-text-sm); }
    .switch { display: inline-flex; align-items: center; gap: 10px; min-height: 44px; font-weight: 700; cursor: pointer; input { width: 22px; height: 22px; accent-color: var(--dc-brand-2); } }
    .row { display: flex; flex-wrap: wrap; align-items: end; gap: 12px; .dc-field { flex: 0 1 220px; } }
    .filter { padding: var(--dc-space-4); .dc-input { max-width: 340px; } }
    .stored { display: inline-flex; align-items: center; gap: 6px; min-height: 44px; margin: 2px 6px 2px 0; padding: 0 12px; border: 1px solid var(--dc-border);
      border-radius: var(--dc-radius-pill); background: none; color: var(--dc-text); font: inherit; font-size: var(--dc-text-xs); cursor: pointer;
      small { color: var(--dc-text-faint); } &:hover { border-color: var(--dc-border-strong); background: var(--dc-surface-2); } }
    .act { text-align: right; white-space: nowrap; .dc-btn + .dc-btn { margin-left: 8px; } }
  `,
})
export class BackupsComponent implements OnInit {
  private readonly api = inject(PlatformApi);
  private readonly toast = inject(ToastService);

  protected readonly data = signal<BackupsOverview | null>(null);
  protected readonly find = signal('');
  protected readonly enabled = signal(false);
  protected readonly every = signal(24);
  protected readonly keep = signal(3);
  protected readonly busy = signal(false);
  protected readonly error = signal('');
  protected readonly target = signal<{ path: string; name: string } | null>(null);
  protected readonly password = signal('');
  protected readonly askError = signal('');
  protected readonly file = signal<File | null>(null);
  protected readonly restorePassword = signal('');
  protected readonly restoreError = signal('');
  protected readonly restoring = signal(false);
  protected readonly restored = signal<RestoreResult | null>(null);
  protected readonly media = signal<MediaSettings | null>(null);
  protected readonly mediaMode = signal<MediaAutoMode>('report');

  protected readonly intervals = computed(() => {
    const list = [{ hours: 12, label: 'Every 12 hours' }, { hours: 24, label: 'Every day' }, { hours: 168, label: 'Every week' }, { hours: 720, label: 'Every 30 days' }];
    return list.some((o) => o.hours === this.every()) ? list : [...list, { hours: this.every(), label: `Every ${this.every()} hours` }];
  });
  protected readonly shown = computed(() => {
    const q = this.find().trim().toLowerCase();
    return this.data()?.restaurants.filter((r) => r.name.toLowerCase().includes(q)) ?? [];
  });
  protected readonly rows = paged(() => this.shown(), () => this.find());

  async ngOnInit() {
    void this.loadMedia();
    await this.load();
    const s = this.data()?.settings;
    if (!s) return;
    this.enabled.set(s.enabled);
    this.every.set(s.everyHours);
    this.keep.set(s.keep);
  }

  private async load() {
    try {
      this.data.set(await this.api.backups());
    } catch (err) {
      this.error.set(errorMessage(err));
    }
  }

  private async loadMedia() {
    try {
      const m = await this.api.mediaSettings();
      this.media.set(m);
      this.mediaMode.set(m.autoMode);
    } catch (err) {
      this.error.set(errorMessage(err));
    }
  }

  protected saveMedia() {
    return this.work(async () => {
      const m = await this.api.saveMediaSettings(this.mediaMode());
      this.media.set(m);
      this.toast.success(m.autoMode === 'on' ? 'Unused photos are now deleted once a day.'
        : m.autoMode === 'report' ? 'The clean-up now only reports what it would delete.' : 'The automatic photo clean-up is off.');
    }, this.error);
  }

  protected mb(bytes: number) {
    return (bytes / 1_000_000).toFixed(1);
  }

  protected saveSettings() {
    return this.work(async () => {
      await this.api.saveBackupSettings({ enabled: this.enabled(), everyHours: this.every(), keep: this.keep() });
      this.toast.success(this.enabled() ? 'Automatic backups are on. The first ones run within 15 minutes.' : 'Automatic backups are off.');
      await this.load();
    }, this.error);
  }

  protected create(id: string, name: string) {
    return this.work(async () => {
      await this.api.createBackup(id);
      this.toast.success(`Backup of ${name} stored in the database.`);
      await this.load();
    }, this.error);
  }

  protected ask(path: string, name: string) {
    this.password.set('');
    this.askError.set('');
    this.target.set({ path, name });
  }

  protected async download() {
    const t = this.target();
    if (!t) return;
    await this.work(async () => {
      await this.api.downloadBackup(t.path, this.password());
      this.target.set(null);
      this.toast.success(`Backup of ${t.name} downloaded.`);
    }, this.askError);
    this.password.set('');
  }

  protected pick(event: Event) {
    this.file.set((event.target as HTMLInputElement).files?.[0] ?? null);
    this.restoreError.set('');
    this.restored.set(null);
  }

  protected async restore() {
    const file = this.file();
    if (!file) return;
    this.restoring.set(true);
    this.restored.set(null);
    await this.work(async () => {
      const r = await this.api.restoreTenant(file, this.restorePassword());
      this.restored.set(r);
      this.toast.success(`${r.name} was restored.`);
      await this.load();
    }, this.restoreError);
    this.restoring.set(false);
    this.restorePassword.set('');
  }

  private async work(job: () => Promise<void>, error: typeof this.error) {
    if (this.busy()) return;
    this.busy.set(true);
    error.set('');
    try {
      await job();
    } catch (err) {
      error.set(errorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }
}
