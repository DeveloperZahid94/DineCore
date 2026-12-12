import { ChangeDetectionStrategy, Component, OnInit, inject, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { IconComponent } from '@dinecore/ui';
import { ToastService, errorMessage } from '@dinecore/web-core';
import { InvoiceListComponent } from './invoice-list.component';
import { PlatformApi, moneyLines, type Invoice, type InvoiceFilter, type Overview } from './platform-api';

const FILTERS: { id: InvoiceFilter; label: string }[] = [
  { id: 'overdue', label: 'Overdue' },
  { id: 'due_soon', label: 'Due in 7 days' },
  { id: 'open', label: 'All unpaid' },
  { id: 'paid', label: 'Paid' },
  { id: 'void', label: 'Void' },
  { id: '', label: 'All' },
];

/** Platform billing: what each restaurant owes DineCore, due dates, reminders and payments. */
@Component({
  selector: 'dc-billing',
  imports: [FormsModule, IconComponent, InvoiceListComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="dc-card toolbar">
      <div class="summary">
        <div><span class="label">Unpaid</span><strong>{{ lines(overview()?.billing?.outstanding) }}</strong></div>
        <div [class.bad]="!!overview()?.billing?.overdueInvoices"><span class="label">Overdue</span><strong>{{ overview()?.billing?.overdueInvoices ? lines(overview()?.billing?.overdue) : 'None' }}</strong></div>
        <div><span class="label">Due in 7 days</span><strong>{{ lines(overview()?.billing?.dueSoon) }}</strong></div>
      </div>
      <div class="pa-row actions">
        <button class="dc-btn" type="button" [attr.aria-expanded]="showGenerate()" (click)="showGenerate.set(!showGenerate())">
          <dc-icon name="filePlus" [size]="16" />Generate due invoices</button>
        <button class="dc-btn dc-btn--primary" type="button" [disabled]="busy()" (click)="remindAll()">
          <dc-icon name="send" [size]="16" />Remind all overdue</button>
      </div>
      @if (showGenerate()) {
        <form class="pa-confirm gen" (ngSubmit)="generateDue()">
          <strong>Create the next invoice for every paying restaurant whose paid period ends soon and that has nothing unpaid.</strong>
          <div class="dc-form-grid">
            <label class="dc-field"><span>Period ends within (days)</span><input class="dc-input" type="number" min="0" max="60" name="daysAhead" [(ngModel)]="gen.daysAhead" /></label>
            <label class="dc-field"><span>Due in (days)</span><input class="dc-input" type="number" min="0" max="90" name="dueDays" [(ngModel)]="gen.dueDays" /></label>
          </div>
          <div class="pa-row">
            <label class="dc-check"><input type="checkbox" name="sendEmail" [(ngModel)]="gen.sendEmail" />Email each invoice to the billing contact</label>
            <span class="pa-spacer"></span>
            <button class="dc-btn dc-btn--ghost" type="button" (click)="showGenerate.set(false)">Cancel</button>
            <button class="dc-btn dc-btn--primary" type="submit" [disabled]="busy()"><dc-icon name="check" [size]="16" />Generate</button>
          </div>
        </form>
      }
    </section>

    <section class="dc-card dc-card--flush">
      <div class="filters">
        <div class="pa-chips" role="group" aria-label="Show">
          @for (f of filters; track f.id) {
            <button type="button" class="pa-chip" [attr.aria-pressed]="filter() === f.id" (click)="setFilter(f.id)">{{ f.label }}
              @if (f.id === 'overdue' && overview()?.billing?.overdueInvoices) { <span class="count">{{ overview()?.billing?.overdueInvoices }}</span> }
              @if (f.id === 'due_soon' && overview()?.billing?.dueSoonInvoices) { <span class="count">{{ overview()?.billing?.dueSoonInvoices }}</span> }
            </button>
          }
        </div>
        <form class="search" (ngSubmit)="load(true)">
          <label class="dc-field"><span class="dc-sr-only">Search invoices</span>
            <dc-icon name="search" [size]="16" class="s-ico" />
            <input class="dc-input" name="search" [(ngModel)]="search" placeholder="Invoice number or restaurant…" />
          </label>
        </form>
      </div>
      <div class="list">
        <dc-invoice-list [invoices]="items()" [showTenant]="true" [emptyText]="emptyText()" (changed)="refresh()" (openTenant)="openTenant.emit($event)" />
      </div>
      <footer class="pager">
        <span class="dc-faint">{{ total() === 0 ? 0 : offset() + 1 }}–{{ offset() + items().length }} of {{ total() }}</span>
        <button class="dc-btn dc-btn--sm" type="button" [disabled]="offset() === 0" (click)="page(-1)">Previous</button>
        <button class="dc-btn dc-btn--sm" type="button" [disabled]="offset() + items().length >= total()" (click)="page(1)">Next</button>
      </footer>
    </section>
  `,
  styles: `
    :host { display: flex; flex-direction: column; gap: var(--dc-space-4); }
    .toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--dc-space-4); }
    .summary { display: flex; flex-wrap: wrap; gap: var(--dc-space-5);
      div { display: flex; flex-direction: column; gap: 2px; }
      .label { font-size: 0.7rem; font-weight: 800; letter-spacing: 0.09em; text-transform: uppercase; color: var(--dc-text-faint); }
      strong { font: 600 var(--dc-text-lg) / 1.2 var(--dc-font-display); font-variant-numeric: tabular-nums; }
      .bad strong { color: var(--dc-danger); } }
    .gen { flex-basis: 100%; }
    .filters { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; padding: var(--dc-space-4); border-bottom: 1px solid var(--dc-border); }
    .search { flex: 0 1 320px; position: relative;
      .dc-input { padding-left: 40px; border-radius: var(--dc-radius-pill); }
      .s-ico { position: absolute; left: 15px; top: 50%; transform: translateY(-50%); color: var(--dc-text-faint); pointer-events: none; z-index: 1; } }
    .list { padding: var(--dc-space-3) var(--dc-space-3) 0; }
    .pager { display: flex; align-items: center; justify-content: flex-end; gap: 10px; padding: var(--dc-space-3) var(--dc-space-4); border-top: 1px solid var(--dc-border); }
    @media (max-width: 640px) { .search { flex-basis: 100%; } .actions { width: 100%; } .actions .dc-btn { flex: 1 1 auto; } }
  `,
})
export class BillingComponent implements OnInit {
  private readonly api = inject(PlatformApi);
  private readonly toast = inject(ToastService);
  readonly overview = input<Overview | null>(null);
  readonly changed = output<void>();
  readonly openTenant = output<string>();

  protected readonly filters = FILTERS;
  protected readonly filter = signal<InvoiceFilter>('overdue');
  protected readonly items = signal<Invoice[]>([]);
  protected readonly total = signal(0);
  protected readonly offset = signal(0);
  protected readonly busy = signal(false);
  protected readonly showGenerate = signal(false);
  protected readonly pageSize = 25;
  protected search = '';
  protected gen = { daysAhead: 7, dueDays: 7, sendEmail: true };
  protected lines = moneyLines;

  async ngOnInit() {
    await this.load();
    // Nothing overdue? Start on everything unpaid instead of an empty list.
    if (this.total() === 0) await this.setFilter('open');
  }

  protected emptyText() {
    return this.filter() === 'overdue' ? 'Nothing overdue. Everyone has paid on time.' : 'No invoices match';
  }

  protected async setFilter(f: InvoiceFilter) {
    this.filter.set(f);
    await this.load(true);
  }

  async load(reset = false) {
    if (reset) this.offset.set(0);
    const params: Record<string, string> = { limit: String(this.pageSize), offset: String(this.offset()) };
    if (this.filter()) params['filter'] = this.filter();
    if (this.search.trim()) params['search'] = this.search.trim();
    try {
      const r = await this.api.invoices(params);
      this.items.set(r.items);
      this.total.set(r.total);
    } catch (err) {
      this.toast.error(errorMessage(err));
    }
  }

  protected async page(delta: number) {
    this.offset.update((o) => Math.max(0, o + delta * this.pageSize));
    await this.load();
  }

  protected async refresh() {
    await this.load();
    this.changed.emit();
  }

  protected async generateDue() {
    await this.run(async () => {
      const r = await this.api.generateDue({ daysAhead: Number(this.gen.daysAhead), dueDays: Number(this.gen.dueDays), sendEmail: this.gen.sendEmail });
      this.toast.success(r.created ? `Created ${r.created} invoice${r.created === 1 ? '' : 's'}, emailed ${r.emailed}` : 'No restaurants are due for a new invoice');
      this.showGenerate.set(false);
      await this.setFilter('open');
    });
  }

  protected async remindAll() {
    await this.run(async () => {
      const r = await this.api.remindOverdue();
      if (r.sent + r.failed === 0) this.toast.show('No overdue invoices need a reminder (each is reminded at most once a day)');
      else if (r.failed) this.toast.error(`Sent ${r.sent} reminder${r.sent === 1 ? '' : 's'}, ${r.failed} failed. Check the mail server.`);
      else this.toast.success(`Sent ${r.sent} payment reminder${r.sent === 1 ? '' : 's'}`);
      await this.load();
    });
  }

  private async run(fn: () => Promise<void>) {
    this.busy.set(true);
    try {
      await fn();
      this.changed.emit();
    } catch (err) {
      this.toast.error(errorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }
}
