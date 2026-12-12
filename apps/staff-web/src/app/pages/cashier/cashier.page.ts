import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { fromMinor, toMinor } from '@dinecore/domain';
import { CountUpDirective, IconComponent, MoneyPipe, RevealDirective, SheetComponent, SpotlightDirective } from '@dinecore/ui';
import { API_URL, AuthStore, BranchStore, RealtimeService, ToastService, newIdempotencyKey } from '@dinecore/web-core';
import { TenantFormat, debounce, opsError, rateLabel, timeIn, waitLabel, type BillDoc, type BillPayment } from '../orders/ops-shared';
import { ReceiptComponent } from './receipt.component';

interface QueueItem {
  sessionId: string; tableLabel: string; status: 'open' | 'bill_requested'; openedAt: string; subtotal: string;
  inProgress: number; billRequestedAt: string | null; bill: BillDoc | null;
}

const MONEY = /^\d{1,10}(\.\d{1,2})?$/;
const safeMinor = (v: string): number | null => (MONEY.test(v.trim()) ? toMinor(v.trim()) : null);

@Component({
  selector: 'dc-cashier-page',
  imports: [FormsModule, MoneyPipe, SheetComponent, ReceiptComponent, IconComponent, SpotlightDirective, RevealDirective, CountUpDirective],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './cashier.page.html',
  styleUrl: './cashier.page.scss',
})
export class CashierPage {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly branches = inject(BranchStore);
  private readonly realtime = inject(RealtimeService);
  private readonly toast = inject(ToastService);
  protected readonly auth = inject(AuthStore);
  protected readonly fmt = inject(TenantFormat);
  protected readonly minor = toMinor;
  protected readonly rate = rateLabel;

  protected readonly queue = signal<QueueItem[]>([]);
  protected readonly loading = signal(true);
  protected readonly error = signal('');
  protected readonly now = signal(Date.now());
  protected readonly selectedId = signal<string | null>(null);
  protected readonly bill = signal<BillDoc | null>(null);
  protected readonly billBusy = signal(false);
  protected readonly paying = signal(false);
  protected readonly closing = signal(false);
  protected readonly lastChange = signal<string | null>(null);

  // payment form
  protected readonly amount = signal('');
  protected readonly tendered = signal('');
  private payKey: { key: string; sig: string } | null = null;

  // reason dialog (reverse / void)
  protected readonly reasonFor = signal<{ kind: 'reverse'; payment: BillPayment } | { kind: 'void' } | null>(null);
  protected readonly reason = signal('');
  protected readonly reasonBusy = signal(false);

  protected readonly sorted = computed(() =>
    [...this.queue()].sort((a, b) => {
      const ra = a.billRequestedAt ? 0 : a.bill ? 1 : 2;
      const rb = b.billRequestedAt ? 0 : b.bill ? 1 : 2;
      if (ra !== rb) return ra - rb;
      return (a.billRequestedAt ?? a.openedAt).localeCompare(b.billRequestedAt ?? b.openedAt);
    }),
  );
  protected readonly selected = computed(() => this.queue().find((q) => q.sessionId === this.selectedId()) ?? null);

  protected readonly amountMinor = computed(() => safeMinor(this.amount()));
  protected readonly tenderedMinor = computed(() => safeMinor(this.tendered()));
  protected readonly remainingMinor = computed(() => (this.bill() ? toMinor(this.bill()!.remaining) : 0));
  protected readonly changeMinor = computed(() => {
    const a = this.amountMinor();
    const t = this.tenderedMinor();
    return a !== null && t !== null && t >= a ? t - a : null;
  });
  protected readonly payError = computed(() => {
    const a = this.amountMinor();
    const t = this.tenderedMinor();
    if (this.amount() && a === null) return 'Enter an amount like 1250 or 1250.50';
    if (a !== null && (a <= 0 || a > this.remainingMinor())) return 'Amount must be more than zero and no more than the balance';
    if (this.tendered() && t === null) return 'Enter the cash received';
    if (a !== null && t !== null && t < a) return 'Cash received is less than the amount';
    return '';
  });
  protected readonly canPay = computed(
    () => !!this.bill() && this.bill()!.status === 'open' && this.amountMinor() !== null && this.tenderedMinor() !== null && !this.payError(),
  );
  protected readonly quick = computed(() => {
    const a = this.amountMinor() ?? this.remainingMinor();
    if (!a) return [];
    const up = (step: number) => Math.ceil(a / step) * step;
    return [...new Set([a, up(50_000), up(100_000), up(500_000)])].filter((v) => v >= a).slice(0, 4);
  });
  protected readonly hasCompletedPayments = computed(() => this.bill()?.payments.some((p) => p.status === 'completed') ?? false);

  private seq = 0;

  constructor() {
    void this.fmt.load();
    const destroyRef = inject(DestroyRef);
    const reload = debounce(() => void this.load(), 200);
    const off = this.realtime.on(
      ['bill.requested', 'bill.generated', 'payment.recorded', 'payment.reversed', 'table.session.closed', 'table.session.opened', 'order.created', 'order.served', 'order.cancelled', 'service.request.created'],
      reload,
    );
    const tick = setInterval(() => this.now.set(Date.now()), 30_000);
    destroyRef.onDestroy(() => {
      off();
      clearInterval(tick);
    });
    effect(() => {
      this.branches.currentId();
      untracked(() => {
        this.loading.set(true);
        this.select(null);
        void this.load();
      });
    });
  }

  async load() {
    const b = this.branches.currentId();
    if (!b) return;
    const seq = ++this.seq;
    try {
      const res = await firstValueFrom(this.http.get<{ items: QueueItem[] }>(`${this.api}/api/v1/branches/${b}/cashier`));
      if (seq !== this.seq) return;
      this.queue.set(res.items);
      this.error.set('');
      // Keep the open bill in sync (e.g. another device took a payment).
      const sel = res.items.find((q) => q.sessionId === this.selectedId());
      if (sel?.bill && !this.paying()) this.setBill(sel.bill, false);
      if (this.selectedId() && !sel && !this.lastChange()) this.select(null);
    } catch (err) {
      if (seq === this.seq) this.error.set(opsError(err));
    } finally {
      if (seq === this.seq) this.loading.set(false);
    }
  }

  protected wait(iso: string | null) {
    return waitLabel(iso, this.now());
  }

  protected time(iso: string | null) {
    return timeIn(iso, this.branches.current()?.timezone, this.fmt.locale());
  }

  protected select(id: string | null) {
    this.selectedId.set(id);
    this.lastChange.set(null);
    this.payKey = null;
    const q = this.queue().find((x) => x.sessionId === id);
    this.bill.set(null);
    if (q?.bill) this.setBill(q.bill, true);
  }

  private setBill(b: BillDoc, resetForm: boolean) {
    const prev = this.bill();
    this.bill.set(b);
    if (resetForm || !prev || prev.id !== b.id || prev.remaining !== b.remaining) {
      this.amount.set(b.remaining);
      this.tendered.set('');
      this.payKey = null;
    }
  }

  protected async generate() {
    const q = this.selected();
    if (!q) return;
    this.billBusy.set(true);
    try {
      this.setBill(await firstValueFrom(this.http.post<BillDoc>(`${this.api}/api/v1/sessions/${q.sessionId}/bill`, null)), true);
      void this.load();
    } catch (err) {
      this.toast.error(opsError(err));
    } finally {
      this.billBusy.set(false);
    }
  }

  protected setTendered(minor: number) {
    this.tendered.set(fromMinor(minor));
  }

  protected addNote(minor: number) {
    this.tendered.set(fromMinor((this.tenderedMinor() ?? 0) + minor));
  }

  protected async pay() {
    const b = this.bill();
    if (!b || !this.canPay()) return;
    const sig = `${b.id}|${this.amount().trim()}|${this.tendered().trim()}`;
    // Same payment retried (e.g. after a network error) => same key => no double charge.
    if (!this.payKey || this.payKey.sig !== sig) this.payKey = { key: newIdempotencyKey(), sig };
    this.paying.set(true);
    try {
      const res = await firstValueFrom(
        this.http.post<{ paymentId: string; changeDue: string; duplicate: boolean; bill: BillDoc }>(
          `${this.api}/api/v1/bills/${b.id}/payments`,
          { amount: this.amount().trim(), tendered: this.tendered().trim() },
          { headers: { 'Idempotency-Key': this.payKey.key } },
        ),
      );
      this.payKey = null;
      this.lastChange.set(res.changeDue);
      this.setBill(res.bill, true);
      this.toast.success(res.bill.status === 'paid' ? 'Bill paid in full' : 'Part payment recorded');
      void this.load();
    } catch (err) {
      this.toast.error(opsError(err));
    } finally {
      this.paying.set(false);
    }
  }

  private readonly receipt = viewChild(ReceiptComponent);

  protected printReceipt() {
    this.receipt()?.print();
  }

  protected async closeTable() {
    const q = this.selected();
    if (!q) return;
    this.closing.set(true);
    try {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/sessions/${q.sessionId}/close`, null));
      this.toast.success(`Table ${q.tableLabel} closed`);
      this.select(null);
      void this.load();
    } catch (err) {
      this.toast.error(opsError(err));
    } finally {
      this.closing.set(false);
    }
  }

  protected askReverse(p: BillPayment) {
    this.reason.set('');
    this.reasonFor.set({ kind: 'reverse', payment: p });
  }

  protected askVoid() {
    this.reason.set('');
    this.reasonFor.set({ kind: 'void' });
  }

  protected async submitReason() {
    const r = this.reasonFor();
    const b = this.bill();
    if (!r || !b || this.reason().trim().length < 3) return;
    this.reasonBusy.set(true);
    try {
      if (r.kind === 'reverse') {
        this.setBill(
          await firstValueFrom(this.http.post<BillDoc>(`${this.api}/api/v1/payments/${r.payment.id}/reverse`, { reason: this.reason().trim() })),
          true,
        );
        this.lastChange.set(null);
        this.toast.success('Payment reversed');
      } else {
        await firstValueFrom(this.http.post(`${this.api}/api/v1/bills/${b.id}/void`, { reason: this.reason().trim() }));
        this.bill.set(null);
        this.toast.success('Bill voided');
      }
      this.reasonFor.set(null);
      void this.load();
    } catch (err) {
      this.toast.error(opsError(err));
    } finally {
      this.reasonBusy.set(false);
    }
  }
}
