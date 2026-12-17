import { ChangeDetectionStrategy, Component, inject, input, output, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { IconComponent, PagesComponent, paged } from '@dinecore/ui';
import { ToastService, errorMessage } from '@dinecore/web-core';
import { METHOD_LABEL, PlatformApi, invoiceBadge, money, type Invoice, type PaymentMethod } from './platform-api';

type Action = { kind: 'pay' | 'void'; invoice: Invoice };

/** Invoice table with Remind / Record payment / Void. Used by the Billing tab and the restaurant sheet. */
@Component({
  selector: 'dc-invoice-list',
  imports: [IconComponent, DatePipe, FormsModule, PagesComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[class.compact]': 'compact()' },
  template: `
    @if (action(); as a) {
      <form class="pa-confirm" [class.pa-confirm--danger]="a.kind === 'void'" (ngSubmit)="confirm(a)">
        @if (a.kind === 'pay') {
          <strong><dc-icon name="wallet" [size]="16" /> Record payment for {{ a.invoice.number }} · {{ fmt(a.invoice) }}</strong>
          <div class="dc-form-grid">
            <label class="dc-field"><span>Method</span>
              <select class="dc-select" name="method" [(ngModel)]="method">
                @for (m of methods; track m[0]) { <option [value]="m[0]">{{ m[1] }}</option> }
              </select>
            </label>
            <label class="dc-field"><span>Reference (optional)</span>
              <input class="dc-input" name="reference" [(ngModel)]="reference" maxlength="120" placeholder="Bank / card transaction ID" />
            </label>
            <label class="dc-field"><span>Paid on</span>
              <input class="dc-input" type="date" name="paidAt" [(ngModel)]="paidAt" [max]="today" />
            </label>
          </div>
          <p class="pa-small">The full amount is marked as paid and the membership is extended to {{ a.invoice.periodEnd | date: 'mediumDate' }}.</p>
        } @else {
          <strong><dc-icon name="ban" [size]="16" /> Void {{ a.invoice.number }}? The restaurant will no longer owe {{ fmt(a.invoice) }}.</strong>
          <label class="dc-field"><span>Reason (required, recorded in the audit log)</span>
            <input class="dc-input" name="reason" [(ngModel)]="reason" maxlength="300" placeholder="e.g. Issued by mistake" />
          </label>
        }
        <div class="pa-row">
          <button class="dc-btn" [class.dc-btn--primary]="a.kind === 'pay'" [class.dc-btn--danger]="a.kind === 'void'" type="submit"
                  [disabled]="busy() || (a.kind === 'void' && reason.trim().length < 3)">
            <dc-icon [name]="a.kind === 'pay' ? 'check' : 'ban'" [size]="16" />{{ a.kind === 'pay' ? 'Mark as paid' : 'Void invoice' }}
          </button>
          <button class="dc-btn dc-btn--ghost" type="button" (click)="action.set(null)">Cancel</button>
        </div>
      </form>
    }

    <div class="dc-table-wrap">
      <table class="dc-table">
        <thead>
          <tr>
            <th>Invoice</th>
            @if (showTenant()) { <th>Restaurant</th> }
            <th class="c-opt">Period</th><th class="num">Amount</th><th>Due</th><th>Status</th><th class="c-opt">Reminders</th><th><span class="dc-sr-only">Actions</span></th>
          </tr>
        </thead>
        <tbody>
          @for (i of rows.items(); track i.id) {
            <tr [class.late]="i.overdue">
              <td data-label="Invoice"><div class="cell"><strong class="pa-mono nowrap">{{ i.number }}</strong><br /><span class="dc-faint small">{{ i.planCode }} · {{ i.billingCycle }}</span></div></td>
              @if (showTenant()) {
                <td data-label="Restaurant"><div class="cell"><button type="button" class="link" (click)="openTenant.emit(i.tenantId)">{{ i.tenantName }}</button>
                  @if (i.billingEmail) { <br /><span class="dc-faint small">{{ i.billingEmail }}</span> }</div></td>
              }
              <td data-label="Period" class="nowrap c-opt">{{ i.periodStart | date: 'd MMM' }} – {{ i.periodEnd | date: 'd MMM y' }}</td>
              <td data-label="Amount" class="num pa-strong">{{ fmt(i) }}</td>
              <td data-label="Due" class="nowrap" [class.pa-danger-text]="i.overdue">{{ i.dueDate | date: 'mediumDate' }}</td>
              <td data-label="Status"><div class="cell">
                <span class="dc-badge" [class]="'dc-badge ' + badge(i).cls">{{ badge(i).text }}</span>
                @if (i.status === 'paid' && i.paymentMethod) { <br /><span class="dc-faint small">{{ methodLabel[i.paymentMethod] }} · {{ i.paidAt | date: 'mediumDate' }}</span> }
                @if (i.status === 'void' && i.voidReason) { <br /><span class="dc-faint small pa-ellipsis" [title]="i.voidReason">{{ i.voidReason }}</span> }
              </div></td>
              <td data-label="Reminders" class="dc-faint small c-opt">
                @if (i.reminderCount) { {{ i.reminderCount }} sent<br />last {{ i.lastReminderAt | date: 'd MMM, HH:mm' }} } @else { — }
              </td>
              <td class="acts">
                @if (i.status === 'open') {
                  <div class="pa-table-actions">
                    <button class="dc-btn dc-btn--sm" type="button" [disabled]="busy()" (click)="remind(i)" [attr.aria-label]="'Send reminder for ' + i.number">
                      <dc-icon name="send" [size]="14" />Remind</button>
                    <button class="dc-btn dc-btn--sm dc-btn--primary" type="button" [disabled]="busy()" (click)="start('pay', i)"
                            [attr.aria-label]="'Record payment for ' + i.number"><dc-icon name="wallet" [size]="14" />Paid</button>
                    <button class="dc-btn dc-btn--sm dc-btn--ghost" type="button" [disabled]="busy()" (click)="start('void', i)"
                            [attr.aria-label]="'Void ' + i.number"><dc-icon name="ban" [size]="14" />Void</button>
                  </div>
                }
              </td>
            </tr>
          } @empty {
            <tr><td [attr.colspan]="(showTenant() ? 8 : 7) - (compact() ? 2 : 0)"><div class="dc-empty"><dc-icon name="receipt" [size]="32" /><strong>{{ emptyText() }}</strong></div></td></tr>
          }
        </tbody>
      </table>
    </div>
    <dc-pages [of]="rows" label="Invoice pages" />
  `,
  styles: `
    :host { display: flex; flex-direction: column; gap: var(--dc-space-3); min-width: 0; }
    .small { font-size: var(--dc-text-xs); }
    .nowrap { white-space: nowrap; }
    tr.late td:first-child { box-shadow: inset 3px 0 0 var(--dc-danger); }
    .link { padding: 0; border: 0; background: none; color: var(--dc-brand-2); font: inherit; font-weight: 700; cursor: pointer; text-align: left; min-height: 32px; }
    .link:hover { text-decoration: underline; }
    .dc-empty dc-icon { color: var(--dc-text-faint); }
    .acts .pa-table-actions { flex-wrap: nowrap; }
    :host(.compact) .c-opt { display: none; }
    .cell { min-width: 0; }
    /* Phones: each invoice becomes a card. */
    @media (max-width: 720px) {
      .dc-table-wrap { overflow: visible; }
      table, tbody, tr, td { display: block; width: 100%; }
      thead { display: none; }
      tr { padding: var(--dc-space-3) var(--dc-space-4); border-bottom: 1px solid var(--dc-border); }
      tr.late { box-shadow: inset 3px 0 0 var(--dc-danger); }
      tr.late td:first-child { box-shadow: none; }
      td { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; padding: 4px 0 !important; border: 0 !important; text-align: right; }
      td[data-label]::before { content: attr(data-label); flex: none; font-size: var(--dc-text-xs); font-weight: 800; letter-spacing: 0.06em; text-transform: uppercase; color: var(--dc-text-faint); text-align: left; }
      td.num { text-align: right; }
      td.acts { padding-top: 10px !important; }
      .acts .pa-table-actions { flex-wrap: wrap; justify-content: flex-start; width: 100%; }
      .acts .dc-btn { flex: 1 1 auto; min-height: 44px; }
      td:has(.dc-empty) { display: block; }
      .cell { text-align: right; overflow-wrap: anywhere; }
    }
  `,
})
export class InvoiceListComponent {
  private readonly api = inject(PlatformApi);
  private readonly toast = inject(ToastService);

  readonly invoices = input.required<Invoice[]>();
  protected readonly rows = paged(() => this.invoices());
  readonly showTenant = input(false);
  readonly emptyText = input('No invoices yet');
  /** Hide period and reminder columns (narrow cards). */
  readonly compact = input(false);
  readonly changed = output<void>();
  readonly openTenant = output<string>();

  protected readonly action = signal<Action | null>(null);
  protected readonly busy = signal(false);
  protected readonly methods = Object.entries(METHOD_LABEL) as [PaymentMethod, string][];
  protected readonly methodLabel = METHOD_LABEL;
  protected readonly today = new Date().toISOString().slice(0, 10);
  protected method: PaymentMethod = 'bank_transfer';
  protected reference = '';
  protected paidAt = this.today;
  protected reason = '';

  protected fmt = (i: Invoice) => money(i.amount, i.currency);
  protected badge = invoiceBadge;

  protected start(kind: Action['kind'], invoice: Invoice) {
    this.method = 'bank_transfer';
    this.reference = '';
    this.paidAt = this.today;
    this.reason = '';
    this.action.set({ kind, invoice });
  }

  protected async remind(i: Invoice) {
    await this.run(async () => {
      await this.api.remind(i.id);
      this.toast.success(`Reminder for ${i.number} sent to ${i.billingEmail ?? 'the billing contact'}`);
    });
  }

  protected async confirm(a: Action) {
    await this.run(async () => {
      if (a.kind === 'pay') {
        await this.api.recordPayment(a.invoice.id, { method: this.method, reference: this.reference.trim() || null, paidAt: this.paidAt || null });
        this.toast.success(`${a.invoice.number} marked as paid`);
      } else {
        await this.api.voidInvoice(a.invoice.id, this.reason.trim());
        this.toast.success(`${a.invoice.number} voided`);
      }
      this.action.set(null);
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
