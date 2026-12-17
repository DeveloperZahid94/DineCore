import { HttpClient, HttpParams } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { toMinor } from '@dinecore/domain';
import { IconComponent, MoneyPipe, PagerComponent, SheetComponent, PAGE_SIZE } from '@dinecore/ui';
import { API_URL, AuthStore, BranchStore, ToastService } from '@dinecore/web-core';
import { TenantFormat, dateTimeIn, debounce, opsError, rateLabel, type BillDoc } from '../orders/ops-shared';
import { todayIn } from '../dashboard/shared/format';
import { downloadCsv } from '../dashboard/shared/csv';
import { ReceiptComponent } from '../cashier/receipt.component';

type Status = 'all' | 'paid' | 'open' | 'void';
type Preset = 'today' | 'yesterday' | '7d' | '30d' | 'month' | 'custom';

interface BillRow {
  id: string; billNumber: string; status: 'open' | 'paid' | 'void'; table: string; branch: string;
  total: string; paid: string; remaining: string; createdAt: string; paidAt: string | null;
  voidedAt: string | null; voidReason: string | null; splitMode: string | null; reversals: number; createdBy: string;
}
interface Summary {
  bills: number; billed: string; collected: string; outstanding: string; paid: number; open: number; void: number;
  voidedTotal: string; average: string;
}
interface Page { summary: Summary; items: BillRow[]; hasMore: boolean; total: number }

const STATUS: Record<BillRow['status'], { label: string; badge: string }> = {
  paid: { label: 'Paid', badge: 'dc-badge--success' },
  open: { label: 'Open', badge: 'dc-badge--info' },
  void: { label: 'Void', badge: 'dc-badge--danger' },
};

/** Every bill issued, searchable, with a summary for the chosen days. */
@Component({
  selector: 'dc-bills-page',
  imports: [FormsModule, IconComponent, MoneyPipe, SheetComponent, ReceiptComponent, PagerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './bills.page.html',
  styleUrl: './bills.page.scss',
})
export class BillsPage {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly toast = inject(ToastService);
  protected readonly auth = inject(AuthStore);
  protected readonly branches = inject(BranchStore);
  protected readonly fmt = inject(TenantFormat);
  protected readonly minor = toMinor;
  protected readonly rate = rateLabel;
  protected readonly statusMeta = STATUS;

  protected readonly tz = computed(() => this.branches.current()?.timezone ?? 'UTC');
  protected readonly preset = signal<Preset>('today');
  protected readonly from = signal(todayIn(this.tz()));
  protected readonly to = signal(todayIn(this.tz()));
  protected readonly status = signal<Status>('all');
  protected readonly q = signal('');
  /** Managers may look across every branch they can see. */
  protected readonly allBranches = signal(false);
  protected readonly canAllBranches = computed(() => this.auth.can('report.read') && this.branches.branches().length > 1);

  protected readonly summary = signal<Summary | null>(null);
  protected readonly items = signal<BillRow[]>([]);
  protected readonly total = signal(0);
  protected readonly page = signal(1);
  protected readonly pageSize = signal(PAGE_SIZE);
  protected readonly loading = signal(false);
  protected readonly error = signal('');
  protected readonly exporting = signal(false);

  protected readonly selected = signal<BillDoc | null>(null);
  protected readonly selectedRow = signal<BillRow | null>(null);
  private readonly receipt = viewChild<ReceiptComponent>('detailReceipt');
  /** Printing straight from the list: the bill being printed, and which row is busy. */
  protected readonly printDoc = signal<BillDoc | null>(null);
  protected readonly printingId = signal<string | null>(null);
  private readonly printer = viewChild<ReceiptComponent>('rowReceipt');
  private seq = 0;

  constructor() {
    void this.fmt.load();
    const searchLater = debounce(() => void this.load(true), 300);
    let firstQ = true;
    effect(() => {
      this.q();
      if (firstQ) {
        firstQ = false;
        return;
      }
      untracked(searchLater);
    });
    effect(() => {
      this.branches.currentId();
      this.status();
      this.allBranches();
      untracked(() => void this.load(true));
    });
    inject(DestroyRef).onDestroy(() => this.seq++);
  }

  protected applyPreset(p: Preset) {
    const tz = this.tz();
    this.preset.set(p);
    const today = todayIn(tz);
    if (p === 'today') this.setRange(today, today);
    if (p === 'yesterday') this.setRange(todayIn(tz, -1), todayIn(tz, -1));
    if (p === '7d') this.setRange(todayIn(tz, -6), today);
    if (p === '30d') this.setRange(todayIn(tz, -29), today);
    if (p === 'month') this.setRange(`${today.slice(0, 8)}01`, today);
    void this.load(true);
  }

  protected customRange(from: string, to: string) {
    this.preset.set('custom');
    if (from) this.from.set(from);
    if (to) this.to.set(to);
    if (this.from() <= this.to()) void this.load(true);
    else this.error.set('Choose a start date on or before the end date.');
  }

  private setRange(from: string, to: string) {
    this.from.set(from);
    this.to.set(to);
  }

  private params(offset: number, limit = 50) {
    let p = new HttpParams().set('from', this.from()).set('to', this.to()).set('limit', limit).set('offset', offset);
    if (!this.allBranches()) p = p.set('branchId', this.branches.currentId() ?? '');
    if (this.status() !== 'all') p = p.set('status', this.status());
    if (this.q().trim()) p = p.set('q', this.q().trim());
    return p;
  }

  /** Loads the current page; `reset` goes back to page 1 (new filters or search). */
  async load(reset = false) {
    if (!this.branches.currentId()) return;
    if (reset) this.page.set(1);
    const seq = ++this.seq;
    this.loading.set(true);
    this.error.set('');
    try {
      const page = await firstValueFrom(this.http.get<Page>(`${this.api}/api/v1/bills`, {
        params: this.params((this.page() - 1) * this.pageSize(), this.pageSize()),
      }));
      if (seq !== this.seq) return;
      this.summary.set(page.summary);
      this.items.set(page.items);
      this.total.set(page.total);
    } catch (err) {
      if (seq === this.seq) this.error.set(opsError(err));
    } finally {
      if (seq === this.seq) this.loading.set(false);
    }
  }

  protected goPage(p: number) {
    this.page.set(p);
    void this.load();
  }

  protected setPageSize(n: number) {
    this.pageSize.set(n);
    void this.load(true);
  }

  protected async open(row: BillRow) {
    this.selectedRow.set(row);
    this.selected.set(null);
    try {
      this.selected.set(await firstValueFrom(this.http.get<BillDoc>(`${this.api}/api/v1/bills/${row.id}`)));
    } catch (err) {
      this.toast.error(opsError(err));
      this.selectedRow.set(null);
    }
  }

  protected close() {
    this.selectedRow.set(null);
    this.selected.set(null);
  }

  protected print() {
    this.receipt()?.print();
  }

  /** Print one bill from the list, without opening it. */
  protected async printRow(row: BillRow, ev: Event) {
    ev.stopPropagation();
    if (this.printingId()) return;
    this.printingId.set(row.id);
    try {
      const doc = await firstValueFrom(this.http.get<BillDoc>(`${this.api}/api/v1/bills/${row.id}`));
      this.printDoc.set(doc);
      // Let the hidden receipt render this bill, then print it.
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      this.printer()?.print();
    } catch (err) {
      this.toast.error(opsError(err));
    } finally {
      this.printingId.set(null);
    }
  }

  /** Every matching bill (not just the loaded page), up to 2,000. */
  protected async exportCsv() {
    this.exporting.set(true);
    try {
      const all: BillRow[] = [];
      for (let offset = 0; offset < 2000; offset += 200) {
        const page = await firstValueFrom(this.http.get<Page>(`${this.api}/api/v1/bills`, { params: this.params(offset, 200) }));
        all.push(...page.items);
        if (!page.hasMore) break;
      }
      downloadCsv(`dinecore-bills-${this.from()}_to_${this.to()}.csv`,
        ['Bill', 'Date', 'Branch', 'Table', 'Status', 'Total', 'Paid', 'Outstanding', 'Split', 'Issued by', 'Void reason'],
        all.map((b) => [b.billNumber, this.when(b.createdAt), b.branch, b.table, b.status, b.total, b.paid,
          b.status === 'open' ? b.remaining : '0.00', b.splitMode ?? '', b.createdBy, b.voidReason ?? '']));
    } catch (err) {
      this.toast.error(opsError(err));
    } finally {
      this.exporting.set(false);
    }
  }

  protected when(iso: string | null) {
    return dateTimeIn(iso, this.tz(), this.fmt.locale());
  }

  protected rangeLabel() {
    const f = this.from();
    const t = this.to();
    return f === t ? f : `${f} → ${t}`;
  }
}
