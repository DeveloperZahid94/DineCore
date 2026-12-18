import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { fromMinor, toMinor } from '@dinecore/domain';
import { CountUpDirective, IconComponent, MoneyPipe, RevealDirective, SheetComponent } from '@dinecore/ui';
import { API_URL, AuthStore, BranchStore, RealtimeService, ToastService, newIdempotencyKey } from '@dinecore/web-core';
import { TenantFormat, debounce, opsError, rateLabel, timeIn, waitLabel, type BillDoc, type BillPart, type BillPayment, type SplitMode } from '../orders/ops-shared';
import { ReceiptComponent } from './receipt.component';
import { PayClaimsComponent } from './pay-claims.component';
import { AccountSelectComponent } from '../../core/account-select.component';
import { MoneyAccountsStore } from '../../core/money-accounts.store';

interface QueueItem {
  sessionId: string; tableLabel: string; status: 'open' | 'bill_requested'; openedAt: string; subtotal: string;
  inProgress: number; billRequestedAt: string | null; bill: BillDoc | null;
}

const MONEY = /^\d{1,10}(\.\d{1,2})?$/;
const safeMinor = (v: string): number | null => (MONEY.test(v.trim()) ? toMinor(v.trim()) : null);

@Component({
  selector: 'dc-cashier-page',
  imports: [FormsModule, MoneyPipe, SheetComponent, ReceiptComponent, IconComponent, RevealDirective, CountUpDirective, AccountSelectComponent, PayClaimsComponent],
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

  // split bill: which share is being collected, and the split editor
  protected readonly partId = signal<string | null>(null);
  protected readonly splitBusy = signal(false);
  protected readonly splitN = signal(2);
  protected readonly customOpen = signal(false);
  protected readonly customAmounts = signal<string[]>([]);

  // payment form
  protected readonly amount = signal('');
  protected readonly tendered = signal('');
  private readonly accounts = inject(MoneyAccountsStore);
  /** The account the money goes into (cash drawer, bank, card machine, wallet). */
  protected readonly accountId = signal('');
  /** Change is only worked out for cash; other accounts take exactly the amount. */
  protected readonly isCash = computed(() => (this.accounts.find(this.accountId())?.kind ?? 'cash') === 'cash');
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

  /** Queue filter: everything, tables asking for the bill (not yet paid), or paid tables waiting to be closed. */
  protected readonly filter = signal<'all' | 'asked' | 'paid'>('all');
  protected readonly counts = computed(() => {
    const q = this.queue();
    return {
      all: q.length,
      asked: q.filter((x) => x.billRequestedAt && x.bill?.status !== 'paid').length,
      paid: q.filter((x) => x.bill?.status === 'paid').length,
    };
  });
  protected readonly shown = computed(() => {
    const f = this.filter();
    return this.sorted().filter((x) =>
      f === 'all' ? true : f === 'paid' ? x.bill?.status === 'paid' : !!x.billRequestedAt && x.bill?.status !== 'paid');
  });
  /** Still to collect across open bills (bill balance, or the running total before a bill exists). */
  protected readonly toCollectMinor = computed(() =>
    this.queue().reduce((s, x) => s + (x.bill ? toMinor(x.bill.remaining) : toMinor(x.subtotal)), 0));

  /** What a table owes now: the bill balance once issued, else the running total (before taxes). */
  protected dueOf(q: QueueItem) {
    return q.bill ? toMinor(q.bill.status === 'paid' ? q.bill.total : q.bill.remaining) : toMinor(q.subtotal);
  }

  protected readonly amountMinor = computed(() => safeMinor(this.amount()));
  protected readonly tenderedMinor = computed(() => safeMinor(this.tendered()));
  protected readonly parts = computed<BillPart[]>(() => this.bill()?.parts ?? []);
  protected readonly part = computed(() => this.parts().find((p) => p.id === this.partId()) ?? null);
  /** What can be collected now: the chosen person's share, or the whole balance. */
  protected readonly remainingMinor = computed(() => {
    const p = this.part();
    if (p) return toMinor(p.remaining);
    return this.bill() ? toMinor(this.bill()!.remaining) : 0;
  });
  /** The split can change until the first payment. */
  protected readonly splitLocked = computed(() => this.bill()?.payments.some((p) => p.status === 'completed') ?? false);
  protected readonly customTotalMinor = computed(() => this.customAmounts().reduce((s, a) => s + (safeMinor(a) ?? NaN), 0));
  protected readonly splitLabel = computed(() => {
    const b = this.bill();
    const pref = b?.splitPreference;
    if (!pref) return null;
    return pref.mode === 'equal' ? `Guests asked to split equally between ${pref.parts}` : 'Guests asked to each pay for their own';
  });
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
    if (!this.isCash()) return '';
    if (this.tendered() && t === null) return 'Enter the cash received';
    if (a !== null && t !== null && t < a) return 'Cash received is less than the amount';
    return '';
  });
  protected readonly canPay = computed(
    () => !!this.bill() && this.bill()!.status === 'open' && this.amountMinor() !== null
      && (!this.isCash() || this.tenderedMinor() !== null) && !this.payError(),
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
    const parts = b.parts ?? [];
    if (parts.length) {
      // Stay on the chosen share while it still owes; otherwise move to the next unpaid one.
      const keep = parts.find((p) => p.id === this.partId() && p.status === 'open');
      this.partId.set((keep ?? parts.find((p) => p.status === 'open'))?.id ?? null);
    } else {
      this.partId.set(null);
    }
    if (b.splitPreference?.mode === 'equal' && b.splitPreference.parts) this.splitN.set(b.splitPreference.parts);
    else if (b.splitMode === 'equal' && parts.length) this.splitN.set(parts.length);
    if (resetForm || !prev || prev.id !== b.id || prev.remaining !== b.remaining) {
      this.amount.set(this.part()?.remaining ?? b.remaining);
      this.tendered.set('');
      this.payKey = null;
    }
  }

  protected choosePart(p: BillPart) {
    if (p.status !== 'open') return;
    this.partId.set(p.id);
    this.amount.set(p.remaining);
    this.tendered.set('');
    this.payKey = null;
  }

  protected partItems(p: BillPart) {
    return p.items.map((i) => `${i.quantity}× ${i.name}`).join(', ');
  }

  protected stepN(d: number) {
    this.splitN.update((n) => Math.min(20, Math.max(2, n + d)));
  }

  protected openCustom() {
    const b = this.bill();
    if (!b) return;
    const n = Math.max(2, this.parts().length || this.splitN());
    const total = toMinor(b.total);
    const base = Math.floor(total / n);
    this.customAmounts.set(Array.from({ length: n }, (_, i) => fromMinor(i === n - 1 ? total - base * (n - 1) : base)));
    this.customOpen.set(true);
  }

  protected setCustom(i: number, v: string) {
    this.customAmounts.update((a) => a.map((x, j) => (j === i ? v : x)));
  }

  protected addCustom(d: number) {
    this.customAmounts.update((a) => (d > 0 ? (a.length < 20 ? [...a, '0'] : a) : a.length > 2 ? a.slice(0, -1) : a));
  }

  protected async setSplit(mode: SplitMode | 'none') {
    const b = this.bill();
    if (!b) return;
    const body = mode === 'equal' ? { mode, parts: this.splitN() } : mode === 'custom' ? { mode, amounts: this.customAmounts().map((a) => a.trim()) } : { mode };
    this.splitBusy.set(true);
    try {
      const doc = await firstValueFrom(this.http.post<BillDoc>(`${this.api}/api/v1/bills/${b.id}/split`, body));
      this.partId.set(null);
      this.setBill(doc, true);
      this.customOpen.set(false);
      this.toast.success(mode === 'none' ? 'One bill for the table' : `Split into ${doc.parts?.length ?? 0} parts`);
    } catch (err) {
      this.toast.error(opsError(err));
    } finally {
      this.splitBusy.set(false);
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
    const part = this.part();
    const sig = `${b.id}|${part?.id ?? ''}|${this.amount().trim()}|${this.tendered().trim()}|${this.accountId()}`;
    // Same payment retried (e.g. after a network error) => same key => no double charge.
    if (!this.payKey || this.payKey.sig !== sig) this.payKey = { key: newIdempotencyKey(), sig };
    this.paying.set(true);
    try {
      const res = await firstValueFrom(
        this.http.post<{ paymentId: string; changeDue: string; duplicate: boolean; bill: BillDoc }>(
          part ? `${this.api}/api/v1/bill-parts/${part.id}/payments` : `${this.api}/api/v1/bills/${b.id}/payments`,
          { amount: this.amount().trim(), tendered: this.isCash() ? this.tendered().trim() : undefined, accountId: this.accountId() || undefined },
          { headers: { 'Idempotency-Key': this.payKey.key } },
        ),
      );
      this.payKey = null;
      this.lastChange.set(res.changeDue);
      this.setBill(res.bill, true);
      this.toast.success(res.bill.status === 'paid' ? 'Bill paid in full' : part ? `${part.label} paid` : 'Part payment recorded');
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
