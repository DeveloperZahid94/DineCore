import { ChangeDetectionStrategy, Component, ElementRef, OnInit, computed, inject, signal, viewChild } from '@angular/core';
import { DecimalPipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { checkSql } from '@dinecore/domain';
import { IconComponent, PagesComponent, SheetComponent, paged } from '@dinecore/ui';
import { ToastService, errorMessage } from '@dinecore/web-core';
import { PlatformApi, type SqlPreview, type SqlResult, type SqlTable } from './platform-api';

/**
 * Read any table; change rows with UPDATE / DELETE / TRUNCATE only after a popup that
 * shows the rows and asks for the admin's password. What is possible is decided by the database role, not by this screen.
 */
@Component({
  selector: 'dc-sql-editor',
  imports: [FormsModule, DecimalPipe, IconComponent, SheetComponent, PagesComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="layout">
      <aside class="dc-card tables" aria-label="Tables">
        <input class="dc-input" type="search" placeholder="Find a table" aria-label="Find a table" [ngModel]="find()" (ngModelChange)="find.set($event)" />
        <ul>
          @for (t of shown(); track t.name) {
            <li>
              <button type="button" [class.on]="opened() === t.name" [attr.aria-expanded]="opened() === t.name"
                      [title]="t.update ? 'Can be changed' : 'Read only'" (click)="pick(t)">
                <dc-icon [name]="t.update ? 'edit' : 'eye'" [size]="13" /><span>{{ t.name }}</span>
              </button>
              @if (opened() === t.name) {
                <ul class="cols">@for (c of t.columns; track c.name) { <li><span>{{ c.name }}</span><small>{{ c.type }}</small></li> }</ul>
              }
            </li>
          } @empty { <li class="dc-faint">No table found</li> }
        </ul>
      </aside>

      <div class="main">
        <div class="dc-card editor">
          <div class="bar">
            <label class="dc-field scope"><span>Restaurant</span>
              <select class="dc-input" [ngModel]="tenant()" (ngModelChange)="tenant.set($event); noMatch.set(false)">
                <option value="">All restaurants</option>
                @for (r of restaurants(); track r.id) { <option [value]="r.id">{{ r.name }}</option> }
              </select>
            </label>
            <button class="dc-btn dc-btn--primary" type="button" [disabled]="busy() || !sql().trim()" (click)="run()">
              <dc-icon name="zap" [size]="16" />{{ busy() ? 'Working…' : 'Run' }}
            </button>
          </div>
          <textarea #box class="dc-input code" rows="7" spellcheck="false" autocapitalize="off" autocomplete="off" aria-label="SQL statement"
            placeholder="select * from orders limit 50" [ngModel]="sql()" (ngModelChange)="sql.set($event); noMatch.set(false)"
            (keydown.control.enter)="run()" (keydown.meta.enter)="run()"></textarea>
          <p class="dc-faint hint">Ctrl + Enter runs it. UPDATE, DELETE and TRUNCATE open a popup with the affected rows, and run only after
            you confirm with your password. DROP is never allowed. Passwords and tokens are never shown.</p>
        </div>

        @if (error() && !preview()) { <p class="dc-alert" role="alert">{{ error() }}</p> }
        @if (noMatch()) { <p class="dc-card none" role="status"><dc-icon name="info" [size]="18" />No rows match. Nothing was changed.</p> }

        @if (result(); as r) {
          <section class="dc-card dc-card--flush" aria-label="Result">
            <p class="count" role="status">{{ r.rows.length | number }} row{{ r.rows.length === 1 ? '' : 's' }}{{ r.more ? ' shown. There are more: add a WHERE or LIMIT.' : '' }}</p>
            @if (r.rows.length) {
              <div class="dc-table-wrap results"><table class="dc-table">
                <thead><tr>@for (c of r.columns; track $index) { <th scope="col">{{ c }}</th> }</tr></thead>
                <tbody>@for (row of rows.items(); track $index) { <tr>@for (v of row; track $index) { <td [class.null]="v === null" [title]="v ?? ''">{{ v ?? 'null' }}</td> }</tr> }</tbody>
              </table></div>
              <dc-pages [of]="rows" label="Result pages" />
            }
          </section>
        }
      </div>
    </section>

    <dc-sheet [open]="!!preview()" label="Confirm the change" [wide]="true" (closed)="cancel()">
      @if (preview(); as p) {
        <form class="confirm" (ngSubmit)="execute()">
          <h2><dc-icon name="warning" />{{ verb().ask }} {{ p.rows | number }} row{{ p.rows === 1 ? '' : 's' }}{{ tenant() ? ' of ' + tenantName() : '' }}?</h2>
          @if (action() === 'truncate') { <p class="all"><strong>This empties the whole table{{ tenant() ? ' for this restaurant' : '' }}.</strong></p> }
          @if (!tenant()) { <p class="all"><strong>All restaurants</strong> are included. Cancel and choose one to limit this.</p> }
          <code class="statement">{{ typed() }}</code>
          <p class="dc-faint">Nothing has changed yet. These are the rows as they are now{{ p.rows > p.sample.length ? ' (first ' + p.sample.length + ')' : '' }}:</p>
          <div class="dc-table-wrap results" tabindex="0" role="region" aria-label="Affected rows"><table class="dc-table">
            <thead><tr>@for (c of sampleColumns(); track c) { <th scope="col">{{ c }}</th> }</tr></thead>
            <tbody>@for (r of p.sample; track $index) { <tr>@for (c of sampleColumns(); track c) { <td>{{ show(r[c]) }}</td> }</tr> }</tbody>
          </table></div>
          @if (error()) { <p class="dc-alert" role="alert">{{ error() }}</p> }
          <label class="dc-field"><span>Your password</span>
            <input class="dc-input" type="password" name="password" [ngModel]="password()" (ngModelChange)="password.set($event)" autocomplete="current-password" required />
          </label>
          <div class="sure">
            <button class="dc-btn dc-btn--ghost" type="button" (click)="cancel()">Cancel</button>
            <button class="dc-btn dc-btn--danger" type="submit" [disabled]="busy() || !password()">
              <dc-icon [name]="action() === 'update' ? 'edit' : 'trash'" [size]="16" />Yes, {{ verb().ask.toLowerCase() }} {{ p.rows | number }} row{{ p.rows === 1 ? '' : 's' }}
            </button>
          </div>
        </form>
      }
    </dc-sheet>
  `,
  styles: `
    .layout { display: grid; gap: var(--dc-space-4); grid-template-columns: 250px minmax(0, 1fr); align-items: start; }
    .main { display: flex; flex-direction: column; gap: var(--dc-space-4); min-width: 0; }
    .tables { position: sticky; top: 84px; display: flex; flex-direction: column; gap: 10px; max-height: calc(100dvh - 110px); padding: 14px;
      > ul { overflow: auto; } ul { margin: 0; padding: 0; list-style: none; } }
    .tables button { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 44px; padding: 0 10px; border: 0; border-radius: 10px; background: none;
      color: var(--dc-text-muted); font: inherit; font-size: var(--dc-text-sm); text-align: left; cursor: pointer; overflow-wrap: anywhere;
      &:hover, &.on { background: var(--dc-surface-2); color: var(--dc-text); } }
    .cols li { display: flex; justify-content: space-between; gap: 8px; padding: 3px 10px 3px 31px; font-size: var(--dc-text-xs); small { color: var(--dc-text-faint); text-align: right; } }
    .editor { display: flex; flex-direction: column; gap: 12px; }
    .bar { display: flex; align-items: end; justify-content: space-between; gap: 12px; }
    .scope { flex: 0 1 340px; min-width: 0; }
    .code { min-height: 150px; resize: vertical; font-family: ui-monospace, Consolas, monospace; font-size: var(--dc-text-sm); line-height: 1.6; }
    .hint, .none, .confirm p { margin: 0; font-size: var(--dc-text-sm); }
    .none { display: flex; align-items: center; gap: 8px; }
    .results { max-height: 60vh; overflow: auto; }
    td { max-width: 320px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: ui-monospace, Consolas, monospace; font-size: var(--dc-text-xs); }
    .null { color: var(--dc-text-faint); font-style: italic; }
    .count { margin: 0; padding: 12px var(--dc-space-4); font-size: var(--dc-text-sm); color: var(--dc-text-muted); }
    .confirm { display: flex; flex-direction: column; gap: 14px; padding: 32px 28px 28px; h2 { padding-right: 44px; } .results { max-height: 30vh; } }
    .statement { max-height: 110px; overflow: auto; padding: 10px 12px; border: 1px solid var(--dc-border); border-radius: var(--dc-radius-md); background: var(--dc-surface-2); font-size: var(--dc-text-xs); white-space: pre-wrap; overflow-wrap: anywhere; }
    h2 { display: flex; align-items: center; gap: 8px; margin: 0; font-family: var(--dc-font-sans); font-size: var(--dc-text-lg); font-weight: 800; dc-icon { color: var(--dc-danger); } }
    .all { color: var(--dc-warning); }
    .sure { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 12px; }
    @media (max-width: 860px) { .layout { grid-template-columns: minmax(0, 1fr); } .tables { position: static; max-height: 240px; } }
  `,
})
export class SqlEditorComponent implements OnInit {
  private readonly api = inject(PlatformApi);
  private readonly toast = inject(ToastService);
  private readonly box = viewChild.required<ElementRef<HTMLTextAreaElement>>('box');

  protected readonly tables = signal<SqlTable[]>([]);
  protected readonly restaurants = signal<{ id: string; name: string }[]>([]);
  protected readonly find = signal('');
  protected readonly opened = signal('');
  protected readonly sql = signal('');
  protected readonly tenant = signal('');
  protected readonly password = signal('');
  protected readonly busy = signal(false);
  protected readonly error = signal('');
  protected readonly result = signal<SqlResult | null>(null);
  protected readonly rows = paged(() => this.result()?.rows, () => this.result());
  protected readonly preview = signal<SqlPreview | null>(null);
  /** Exactly what was previewed is what gets executed. */
  private readonly previewed = signal('');
  protected readonly typed = signal('');
  protected readonly action = signal<'update' | 'delete' | 'truncate'>('update');
  protected readonly noMatch = signal(false);

  protected readonly shown = computed(() => this.tables().filter((t) => t.name.includes(this.find().trim().toLowerCase())));
  protected readonly tenantName = computed(() => this.restaurants().find((r) => r.id === this.tenant())?.name ?? '');
  protected readonly verb = computed(() => (this.action() === 'update' ? { ask: 'Update', done: 'updated' } : { ask: 'Delete', done: 'deleted' }));
  protected readonly sampleColumns = computed(() => Object.keys(this.preview()?.sample[0] ?? {}));

  async ngOnInit() {
    try {
      const r = await this.api.sqlTables();
      this.tables.set(r.tables);
      this.restaurants.set(r.restaurants);
    } catch (err) {
      this.error.set(errorMessage(err));
    }
  }

  protected pick(t: SqlTable) {
    this.opened.update((o) => (o === t.name ? '' : t.name));
    // Never replaces something the admin typed.
    if (!this.sql().trim() || /^select \* from \w+ limit 50$/.test(this.sql())) this.sql.set(`select * from ${t.name} limit 50`);
    this.preview.set(null);
    this.box().nativeElement.focus();
  }

  protected async run() {
    if (this.busy()) return;
    const c = checkSql(this.sql());
    this.error.set(c.kind === 'refused' ? c.reason : '');
    this.preview.set(null);
    this.result.set(null);
    this.noMatch.set(false);
    this.password.set('');
    if (c.kind === 'refused') return;
    await this.work(async () => {
      if (c.kind === 'read') return this.result.set(await this.api.sqlRead(c.sql, this.tenant() || null));
      const p = await this.api.sqlPreview(c.sql, this.tenant() || null);
      if (p.rows === 0) return this.noMatch.set(true);
      this.previewed.set(c.sql);
      this.typed.set(this.sql().trim());
      this.action.set(c.action);
      this.preview.set(p);
    });
  }

  protected async execute() {
    const p = this.preview();
    if (!p || this.busy()) return;
    const verb = this.verb().done;
    await this.work(async () => {
      const r = await this.api.sqlExecute(this.previewed(), this.tenant() || null, p.rows, this.password());
      this.preview.set(null);
      this.toast.success(`${r.rows} row${r.rows === 1 ? '' : 's'} ${verb}. The old values are kept in sql_changes.`);
    });
    this.password.set('');
  }

  protected cancel() {
    this.error.set('');
    this.preview.set(null);
    this.password.set('');
  }

  protected show(v: unknown) {
    return v === null || v === undefined ? 'null' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  }

  private async work(job: () => Promise<unknown>) {
    this.busy.set(true);
    this.error.set('');
    try {
      await job();
    } catch (err) {
      this.error.set(errorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }
}
