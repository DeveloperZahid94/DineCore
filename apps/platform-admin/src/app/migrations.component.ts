import { ChangeDetectionStrategy, Component, DestroyRef, OnInit, computed, inject, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { IconComponent, PagesComponent, SheetComponent, paged } from '@dinecore/ui';
import { ToastService, errorMessage } from '@dinecore/web-core';
import { PlatformApi, type MigrationItem, type MigrationsOverview } from './platform-api';

/** Which database changes are applied, which are waiting, and whether the security rules still hold. */
@Component({
  selector: 'dc-migrations',
  imports: [FormsModule, DatePipe, IconComponent, SheetComponent, PagesComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (error()) { <p class="dc-alert" role="alert">{{ error() }}</p> }
    @if (data(); as d) {
      @if (d.problem) { <p class="dc-alert" role="alert">{{ d.problem }}</p> }
      @if (d.last && !d.last.ok && !d.running) {
        <p class="dc-alert failed" role="alert"><strong>The last run stopped.</strong> The file that failed changed nothing. {{ d.last.message }}</p>
      }

      <section class="dc-card dc-card--flush" [attr.aria-busy]="!!d.running">
        <div class="head">
          <div>
            <h2><dc-icon [name]="pending().length ? 'hourglass' : 'checkCircle'" />{{ pending().length ? pending().length + ' waiting' : 'Up to date' }}</h2>
            <p class="dc-faint" aria-live="polite">
              @if (d.running; as r) { Working: {{ r.current }}@if (r.total) { ({{ r.done + 1 }} of {{ r.total }}) } }
              @else if (latest(); as l) { Latest migration: {{ l.version }} {{ title(l) }}, {{ l.appliedAt | date: 'd MMM y, HH:mm' }} }
            </p>
          </div>
          <div class="actions">
            <button type="button" class="dc-btn" [disabled]="!!d.running" (click)="load()"><dc-icon name="refresh" [size]="16" />Check again</button>
            @if (pending().length && d.canApply) {
              <button type="button" class="dc-btn dc-btn--primary" [disabled]="!!d.running || !!d.problem" (click)="ask()"><dc-icon name="zap" [size]="16" />{{ d.running ? 'Applying…' : 'Review and apply' }}</button>
            }
          </div>
        </div>
        @if (!d.canApply) {
          <p class="note dc-faint"><dc-icon name="lock" [size]="14" />View only on this server. GitHub applies migrations automatically before each release, so nothing should be waiting here.</p>
        }
        @if (pending().length) { <ul class="files">
          @for (i of pending(); track i.path) {
            <li><button type="button" (click)="view(i)">
              <span class="dc-badge dc-badge--warning">{{ i.kind === 'migration' ? 'New migration' : (i.isNew ? 'New ' : 'Updated ') + (i.path.includes('/seed/') ? 'seed data' : 'functions') }}</span>
              <strong>{{ i.version }} {{ title(i) }}</strong>
              @if (i.destructive) { <span class="dc-badge dc-badge--danger">Can remove data</span> }
              <dc-icon name="chevronRight" [size]="16" />
            </button></li>
          }
        </ul> }
      </section>

      @if (d.checks.length) {
        <section class="dc-card">
          <h2><dc-icon name="shield" />Safety checks</h2>
          <p class="dc-faint">Read from the live database each time you open this page.</p>
          <ul class="checks">
            @for (c of d.checks; track c.name) {
              <li [class.bad]="!c.ok"><dc-icon [name]="c.ok ? 'checkCircle' : 'warning'" [size]="18" />
                <span>{{ c.name }}<span class="dc-sr-only">: {{ c.ok ? 'passed' : 'failed' }}</span>@if (!c.ok) { <small>{{ c.found.join(', ') }}</small> }</span></li>
            }
          </ul>
        </section>
      }

      <section class="dc-card dc-card--flush">
        <div class="filter">
          <label class="dc-field"><span>Show</span>
            <select class="dc-input" name="show" [ngModel]="show()" (ngModelChange)="show.set($event)">
              <option value="migration">Migrations</option><option value="repeatable">Functions and seed data</option><option value="runs">Run history</option>
            </select>
          </label>
        </div>
        <div class="dc-table-wrap"><table class="dc-table">
          @if (show() === 'runs') {
            <thead><tr><th scope="col">When</th><th scope="col">By</th><th scope="col">Result</th></tr></thead>
            <tbody>
              @for (r of runs.items(); track r.id) {
                <tr><td>{{ r.startedAt | date: 'd MMM y, HH:mm' }}<br /><span class="dc-faint">{{ (r.durationMs / 1000).toFixed(1) }} s</span></td>
                  <td>{{ r.actor }}</td>
                  <td><span class="dc-badge" [class.dc-badge--success]="!r.error" [class.dc-badge--danger]="r.error">{{ r.error ? 'Stopped' : 'Applied' }}</span>
                    <small class="detail">{{ names(r.applied) }}@if (r.error) { <br />{{ r.failedFile }}: {{ r.error }} }</small></td></tr>
              } @empty { <tr><td colspan="3"><div class="dc-empty"><dc-icon name="history" [size]="32" /><strong>No runs recorded yet</strong></div></td></tr> }
            </tbody>
          } @else {
            <thead><tr><th scope="col">File</th><th scope="col">Status</th><th scope="col">Applied</th></tr></thead>
            <tbody>
              @for (u of show() === 'migration' ? d.unknown : []; track u.version) {
                <tr><td><strong>{{ u.version }} {{ u.name }}</strong></td><td><span class="dc-badge dc-badge--danger">Not on this server</span></td><td>{{ u.appliedAt | date: 'd MMM y, HH:mm' }}</td></tr>
              }
              @for (i of files.items(); track i.path) {
                <tr><td><button type="button" class="link" (click)="view(i)" [title]="i.path">{{ i.version }} {{ title(i) }}</button></td>
                  <td><span class="dc-badge" [class.dc-badge--success]="i.state === 'applied'" [class.dc-badge--warning]="i.state === 'pending'" [class.dc-badge--danger]="i.state === 'edited' || i.state === 'older'">{{ labels[i.state] }}</span></td>
                  <td>{{ i.appliedAt ? (i.appliedAt | date: 'd MMM y, HH:mm') : '–' }}</td></tr>
              }
            </tbody>
          }
        </table></div>
        @if (show() === 'runs') { <dc-pages [of]="runs" label="Run pages" /> } @else { <dc-pages [of]="files" label="File pages" /> }
      </section>
    }

    <dc-sheet [open]="!!file()" label="Migration file" (closed)="file.set(null)">
      @if (file(); as f) { <div class="ask"><h2>{{ f.path }}</h2><pre tabindex="0">{{ f.sql }}</pre></div> }
    </dc-sheet>

    <dc-sheet [open]="asking()" label="Apply migrations" (closed)="asking.set(false)">
      @if (asking()) {
        <form class="ask" (ngSubmit)="apply()">
          <h2>Apply {{ pending().length }} {{ pending().length === 1 ? 'file' : 'files' }}</h2>
          <ul class="plain">@for (i of pending(); track i.path) { <li>{{ i.version }} {{ title(i) }}@if (i.destructive) { <span class="dc-badge dc-badge--danger">Can remove data</span> }</li> }</ul>
          <p>They run in this order. If one fails, that file changes nothing and the rest wait. There is no undo button: a mistake is fixed with a new migration.</p>
          <label class="tick"><input type="checkbox" name="backup" [(ngModel)]="backup" /><span>Store a backup of every restaurant first<small>Takes the place of the oldest stored backups.</small></span></label>
          @if (askError()) { <p class="dc-alert" role="alert">{{ askError() }}</p> }
          <label class="dc-field"><span>Your password</span>
            <input class="dc-input" type="password" name="password" [(ngModel)]="password" required autocomplete="current-password" />
          </label>
          <button class="dc-btn dc-btn--primary dc-btn--block" type="submit" [disabled]="busy() || !password()"><dc-icon name="zap" [size]="16" />{{ busy() ? 'Starting…' : 'Apply now' }}</button>
        </form>
      }
    </dc-sheet>
  `,
  styles: `
    :host { display: flex; flex-direction: column; gap: var(--dc-space-4); }
    .head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 16px; padding: var(--dc-space-4); }
    .actions { display: flex; flex-wrap: wrap; gap: 8px; }
    h2 { display: flex; align-items: center; gap: 8px; margin: 0 0 4px; font-family: var(--dc-font-sans); font-size: var(--dc-text-lg); font-weight: 800; overflow-wrap: anywhere; dc-icon { color: var(--dc-brand-2); } }
    p { margin: 0; font-size: var(--dc-text-sm); }
    .failed { white-space: pre-line; overflow-wrap: anywhere; }
    .note { display: flex; gap: 8px; align-items: start; padding: 0 var(--dc-space-4) var(--dc-space-4); dc-icon { margin-top: 3px; } }
    ul { margin: 0; padding: 0; list-style: none; }
    .files li { border-top: 1px solid var(--dc-border); }
    .files button { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; width: 100%; min-height: 52px; padding: 8px var(--dc-space-4); border: 0; background: none; color: var(--dc-text); font: inherit; text-align: left; cursor: pointer;
      > dc-icon { margin-left: auto; color: var(--dc-text-faint); } &:hover { background: var(--dc-surface-2); } }
    .checks { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 340px), 1fr)); gap: 10px 24px; margin-top: var(--dc-space-3); font-size: var(--dc-text-sm);
      li { display: flex; gap: 10px; } dc-icon { flex: none; color: var(--dc-success); } .bad dc-icon { color: var(--dc-danger); } .bad { font-weight: 700; } small { display: block; overflow-wrap: anywhere; } }
    .filter { padding: var(--dc-space-4); .dc-field { max-width: 280px; } }
    .link { min-height: 44px; padding: 0; border: 0; background: none; color: var(--dc-text); font: inherit; font-weight: 700; text-align: left; cursor: pointer; &:hover { text-decoration: underline; } }
    .detail { display: block; margin-top: 4px; color: var(--dc-text-faint); overflow-wrap: anywhere; white-space: pre-line; }
    .ask { display: flex; flex-direction: column; gap: var(--dc-space-4); padding: 32px 28px 28px; h2 { padding-right: 44px; } }
    .plain { display: flex; flex-direction: column; gap: 6px; max-height: 30vh; overflow: auto; font-weight: 700; font-size: var(--dc-text-sm); }
    .tick { display: flex; align-items: start; gap: 12px; min-height: 44px; font-size: var(--dc-text-sm); font-weight: 700; cursor: pointer; input { flex: none; width: 22px; height: 22px; accent-color: var(--dc-brand-2); } small { display: block; font-weight: 400; color: var(--dc-text-faint); } }
    pre { max-height: 65vh; margin: 0; padding: var(--dc-space-3); overflow: auto; border: 1px solid var(--dc-border); border-radius: var(--dc-radius-md); background: var(--dc-surface-2); font-size: var(--dc-text-xs); line-height: 1.5; }
  `,
})
export class MigrationsComponent implements OnInit {
  private readonly api = inject(PlatformApi);
  private readonly toast = inject(ToastService);
  private timer?: ReturnType<typeof setTimeout>;
  private destroyed = false;

  protected readonly labels = { applied: 'Applied', pending: 'Waiting', edited: 'Edited after applying', older: 'Database is newer' };
  protected readonly data = signal<MigrationsOverview | null>(null);
  protected readonly error = signal('');
  protected readonly show = signal<'migration' | 'repeatable' | 'runs'>('migration');
  protected readonly file = signal<{ path: string; sql: string } | null>(null);
  protected readonly asking = signal(false);
  protected readonly askError = signal('');
  protected readonly backup = signal(true);
  protected readonly password = signal('');
  protected readonly busy = signal(false);

  protected readonly pending = computed(() => this.data()?.items.filter((i) => i.state === 'pending') ?? []);
  protected readonly latest = computed(() => this.data()?.items.filter((i) => i.kind === 'migration' && i.appliedAt).at(-1));
  protected readonly listed = computed(() => {
    const list = this.data()?.items.filter((i) => i.kind === this.show()) ?? [];
    return this.show() === 'migration' ? [...list].reverse() : list;
  });
  protected readonly files = paged(() => this.listed(), () => this.show());
  protected readonly runs = paged(() => this.data()?.runs);

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      this.destroyed = true;
      clearTimeout(this.timer);
    });
  }

  ngOnInit() {
    return this.load();
  }

  protected title(i: MigrationItem) {
    const t = i.name.replace(/_/g, ' ');
    return t.charAt(0).toUpperCase() + t.slice(1);
  }

  protected names(paths: string[]) {
    return paths.map((p) => p.split('/').at(-1)).join(', ');
  }

  protected async load() {
    clearTimeout(this.timer);
    const wasRunning = !!this.data()?.running;
    try {
      const d = await this.api.migrations();
      this.data.set(d);
      this.error.set('');
      if (wasRunning && !d.running && d.last?.ok) this.toast.success(d.last.message);
    } catch (err) {
      this.error.set(errorMessage(err));
    }
    // While something runs, keep asking; also after a failed request, because the server may be busy.
    if (this.data()?.running && !this.destroyed) this.timer = setTimeout(() => void this.load(), 1500);
  }

  protected async view(i: MigrationItem) {
    try {
      this.file.set(await this.api.migrationFile(i.path));
    } catch (err) {
      this.toast.error(errorMessage(err));
    }
  }

  protected ask() {
    this.password.set('');
    this.askError.set('');
    this.backup.set(this.pending().some((i) => i.kind === 'migration'));
    this.asking.set(true);
  }

  protected async apply() {
    const d = this.data();
    if (!d || this.busy()) return;
    this.busy.set(true);
    this.askError.set('');
    try {
      await this.api.applyMigrations(d.hash, this.backup(), this.password());
      this.asking.set(false);
      this.data.set({ ...d, running: { current: 'Starting', done: 0, total: 0 }, last: null });
      await this.load();
    } catch (err) {
      this.askError.set(errorMessage(err));
    } finally {
      this.password.set('');
      this.busy.set(false);
    }
  }
}
