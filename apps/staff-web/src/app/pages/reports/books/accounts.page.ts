import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, inject, linkedSignal, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { MONEY_ACCOUNT_KIND_LABEL, type AccountsReport, type MoneyAccount } from '@dinecore/contracts';
import { PAGE_SIZE, PagerComponent, PagesComponent, paged } from '@dinecore/ui';
import { API_URL, ToastService, errorMessage } from '@dinecore/web-core';
import { ReportFrameComponent } from './report-frame.component';
import { ReportFilters } from './report-filters';
import { AmountPipe, CountPipe, useReport } from './use-report';
import { dayLabel, downloadReportCsv, signedFromMinor, signedMinor } from './report-util';

const ALL_ROWS = 50_000;
const PRINT_ROWS = 2_000;
type View = 'balances' | 'days' | 'entries';
const KIND_TEXT: Record<AccountsReport['entries'][number]['kind'], string> = {
  guest_payment: 'Guest payment', expense: 'Expense', salary: 'Salary', supplier_advance: 'Supplier advance',
  transfer_in: 'Transfer in', transfer_out: 'Transfer out',
};

@Component({
  selector: 'dc-report-accounts',
  imports: [ReportFrameComponent, AmountPipe, CountPipe, PagerComponent, PagesComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dc-report-frame title="Accounts" [head]="r.data()?.head ?? null" [loading]="r.loading()" [error]="r.error()" (csv)="csv()"
                     [beforePrint]="loadAll" [afterPrint]="dropAll">
      <label filters class="dc-field"><span>Show</span>
        <select class="dc-select" (change)="view.set($any($event.target).value)">
          <option value="balances" [selected]="view() === 'balances'">Balances</option>
          <option value="days" [selected]="view() === 'days'">Day by day</option>
          <option value="entries" [selected]="view() === 'entries'">Every entry</option>
        </select></label>
      <label filters class="dc-field"><span>Account</span>
        <select class="dc-select" (change)="accountId.set($any($event.target).value)">
          <option value="" [selected]="!accountId()">All accounts</option>
          @for (a of accounts(); track a.id) { <option [value]="a.id" [selected]="a.id === accountId()">{{ a.name }}{{ a.archived ? ' (closed)' : '' }}</option> }
        </select></label>

      @if (r.data(); as d) {
        <div class="rpt-table-wrap">
          @switch (view()) {
            @case ('balances') {
              <table>
                <thead><tr><th scope="col">Account</th><th scope="col">Type</th><th scope="col" class="num">Opening</th><th scope="col" class="num">Money in</th>
                  <th scope="col" class="num">Money out</th><th scope="col" class="num">Closing</th></tr></thead>
                <tbody>
                  @for (a of d.accounts; track a.id) {
                    <tr><td>{{ a.name }}@if (a.closed) { <span class="rpt-badge">closed</span> }</td><td>{{ kind(a.kind) }}</td>
                      <td class="num">{{ a.opening | amt }}</td><td class="num">{{ a.in | amt }}</td><td class="num">{{ a.out | amt }}</td>
                      <td class="num" [class.neg]="neg(a.closing)">{{ a.closing | amt }}</td></tr>
                  } @empty { <tr><td colspan="6" class="rpt-empty">No accounts yet. Set them up in Settings → Accounts.</td></tr> }
                </tbody>
                <tfoot><tr><td colspan="2">Total</td><td class="num">{{ d.totals.opening | amt }}</td><td class="num">{{ d.totals.in | amt }}</td>
                  <td class="num">{{ d.totals.out | amt }}</td><td class="num">{{ d.totals.closing | amt }}</td></tr></tfoot>
              </table>
            }
            @case ('days') {
              <table>
                <thead><tr><th scope="col">Day</th><th scope="col" class="num">Money in</th><th scope="col" class="num">Money out</th><th scope="col" class="num">Net</th></tr></thead>
                <tbody>
                  @for (x of (all() ? d.days : days.items()); track x.day) {
                    <tr><td>{{ day(x.day) }}</td><td class="num">{{ x.in | amt }}</td><td class="num">{{ x.out | amt }}</td>
                      <td class="num" [class.neg]="neg(x.net)">{{ x.net | amt }}</td></tr>
                  } @empty { <tr><td colspan="4" class="rpt-empty">No money in or out in this period.</td></tr> }
                </tbody>
                <tfoot><tr><td>Total</td><td class="num">{{ d.totals.in | amt }}</td><td class="num">{{ d.totals.out | amt }}</td>
                  <td class="num">{{ net() | amt }}</td></tr></tfoot>
              </table>
              @if (!all()) { <div class="no-print"><dc-pages [of]="days" label="Day pages" /></div> }
            }
            @case ('entries') {
              <table>
                <thead><tr><th scope="col">Date</th><th scope="col">Time</th>@if (!accountId()) { <th scope="col">Account</th> }
                  <th scope="col">Type</th><th scope="col">Details</th><th scope="col" class="num">In</th><th scope="col" class="num">Out</th>
                  @if (accountId()) { <th scope="col" class="num">Balance</th> }</tr></thead>
                <tbody>
                  @if (accountId() && page() === 1 && !all()) {
                    <tr class="sub"><td [attr.colspan]="6">Opening balance</td><td class="num">{{ d.totals.opening | amt }}</td></tr>
                  }
                  @for (e of (all() ?? d.entries); track $index) {
                    <tr><td>{{ day(e.day) }}</td><td>{{ e.time }}</td>@if (!accountId()) { <td>{{ e.account }}</td> }
                      <td>{{ kindText[e.kind] }}</td><td>{{ e.description }}</td>
                      <td class="num">{{ zero(e.in) ? '' : (e.in | amt) }}</td><td class="num">{{ zero(e.out) ? '' : (e.out | amt) }}</td>
                      @if (accountId()) { <td class="num" [class.neg]="neg(e.balance)">{{ e.balance | amt }}</td> }</tr>
                  } @empty { <tr><td colspan="8" class="rpt-empty">No money in or out in this period.</td></tr> }
                </tbody>
                <tfoot><tr><td [attr.colspan]="accountId() ? 4 : 5">Total · {{ d.total | cnt }} entries</td><td class="num">{{ d.totals.in | amt }}</td>
                  <td class="num">{{ d.totals.out | amt }}</td>@if (accountId()) { <td class="num">{{ d.totals.closing | amt }}</td> }</tr></tfoot>
              </table>
              @if (!all()) {
                <div class="no-print"><dc-pager [total]="d.total" [page]="page()" [pageSize]="size" [sizes]="[]" label="Entry pages" (pageChange)="page.set($event)" /></div>
              }
            }
          }
        </div>
      }
    </dc-report-frame>
  `,
})
export class AccountsReportPage {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly f = inject(ReportFilters);
  private readonly toast = inject(ToastService);
  protected readonly size = PAGE_SIZE;
  protected readonly view = signal<View>('balances');
  protected readonly accountId = signal('');
  protected readonly accounts = signal<MoneyAccount[]>([]);
  protected readonly page = linkedSignal({ source: () => [this.f.query(), this.accountId()], computation: () => 1 });
  protected readonly r = useReport<AccountsReport>('accounts', () => ({
    accountId: this.accountId(), limit: this.size, offset: (this.page() - 1) * this.size,
  }));
  protected readonly days = paged(() => this.r.data()?.days ?? [], () => this.r.data());
  protected readonly all = signal<AccountsReport['entries'] | null>(null);
  /** Money in − money out, in exact minor units. */
  protected readonly net = computed(() => {
    const t = this.r.data()?.totals;
    return t ? signedFromMinor(signedMinor(t.in) - signedMinor(t.out)) : '0';
  });
  protected readonly kindText = KIND_TEXT;
  protected readonly day = dayLabel;

  constructor() {
    void firstValueFrom(this.http.get<MoneyAccount[]>(`${this.api}/api/v1/money-accounts`, { params: { archived: 'true' } }))
      .then((a) => this.accounts.set(a)).catch(() => undefined);
  }

  protected kind(k: string) {
    return MONEY_ACCOUNT_KIND_LABEL[k as keyof typeof MONEY_ACCOUNT_KIND_LABEL] ?? k;
  }
  protected neg(v: string | null | undefined) {
    return signedMinor(v) < 0;
  }
  protected zero(v: string) {
    return signedMinor(v) === 0;
  }

  protected readonly loadAll = async () => {
    if (this.view() === 'balances') return true;
    if (this.view() === 'days') {
      this.all.set([]);
      return true;
    }
    const total = this.r.data()?.total ?? 0;
    if (total > PRINT_ROWS) {
      this.toast.error(`${total.toLocaleString()} entries is too many to print (about ${Math.ceil(total / 45).toLocaleString()} pages). Choose a shorter period, or use CSV.`);
      return false;
    }
    this.all.set((await this.r.fetch({ limit: PRINT_ROWS, offset: 0 })).entries);
    return true;
  };
  protected readonly dropAll = () => this.all.set(null);

  protected async csv() {
    const d = this.r.data();
    if (!d) return;
    if (this.view() === 'balances') {
      downloadReportCsv('account-balances', 'Account balances', d.head, [{
        headers: ['Account', 'Type', 'Opening', 'Money in', 'Money out', 'Closing'],
        rows: [...d.accounts.map((a) => [a.name, this.kind(a.kind), a.opening, a.in, a.out, a.closing]),
               ['Total', '', d.totals.opening, d.totals.in, d.totals.out, d.totals.closing]],
      }]);
      return;
    }
    if (this.view() === 'days') {
      downloadReportCsv('accounts-by-day', 'Money in and out by day', d.head, [{
        headers: ['Day', 'Money in', 'Money out', 'Net'],
        rows: [...d.days.map((x) => [x.day, x.in, x.out, x.net]), ['Total', d.totals.in, d.totals.out, this.net()]],
      }]);
      return;
    }
    try {
      const all = await this.r.fetch({ limit: ALL_ROWS, offset: 0 });
      if (all.total > all.entries.length) this.toast.error(`Only the first ${all.entries.length.toLocaleString()} entries fit in one file. Choose a shorter period.`);
      const one = !!this.accountId();
      downloadReportCsv('account-entries', one ? `Account statement · ${all.accounts[0]?.name ?? ''}` : 'Account entries', all.head, [{
        headers: ['Date', 'Time', 'Account', 'Type', 'Details', 'In', 'Out', ...(one ? ['Balance'] : [])],
        rows: [...(one ? [['', '', all.accounts[0]?.name ?? '', 'Opening balance', '', '', '', all.totals.opening]] : []),
               ...all.entries.map((e) => [e.day, e.time, e.account, KIND_TEXT[e.kind], e.description, e.in, e.out, ...(one ? [e.balance] : [])]),
               ['Total', '', '', '', '', all.totals.in, all.totals.out, ...(one ? [all.totals.closing] : [])]],
      }]);
    } catch (err) {
      this.toast.error(errorMessage(err));
    }
  }
}
