import { ChangeDetectionStrategy, Component, ElementRef, ViewEncapsulation, computed, inject, input } from '@angular/core';
import { toMinor } from '@dinecore/domain';
import { MoneyPipe } from '@dinecore/ui';
import { dateTimeIn, type BillDoc } from '../orders/ops-shared';

/**
 * 80 mm thermal receipt. Hidden on screen; print() copies it into an isolated
 * iframe so ONLY the receipt prints (no app chrome, no blank pages).
 */
const PRINT_CSS = `
  @page { size: 80mm auto; margin: 0; }
  html, body { margin: 0; background: #fff; }
  .dc-receipt { width: 72mm; padding: 4mm; color: #000; font: 11px/1.35 'Courier New', ui-monospace, monospace; }
  .dc-receipt h1 { font: 700 15px/1.2 'Courier New', monospace; text-align: center; margin: 0 0 2px; }
  .dc-receipt p { margin: 0; }
  .dc-receipt .c { text-align: center; }
  .dc-receipt hr { border: 0; border-top: 1px dashed #000; margin: 6px 0; }
  .dc-receipt .kv, .dc-receipt .line { display: flex; justify-content: space-between; gap: 8px; }
  .dc-receipt .line .d { flex: 1; overflow-wrap: anywhere; }
  .dc-receipt .a, .dc-receipt .kv span:last-child { white-space: nowrap; }
  .dc-receipt .total { font-weight: 700; font-size: 13px; margin-top: 3px; }
  .dc-receipt .foot { margin-top: 4px; }
  .dc-receipt .tiny { font-size: 9px; margin-top: 4px; }
`;

@Component({
  selector: 'dc-receipt',
  imports: [MoneyPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  encapsulation: ViewEncapsulation.None,
  template: `
    <div class="dc-receipt" aria-hidden="true">
      <h1>{{ bill().restaurantName }}</h1>
      <p class="c">{{ bill().branchName }}</p>
      @if (bill().branchAddress) { <p class="c">{{ bill().branchAddress }}</p> }
      @if (bill().branchPhone) { <p class="c">{{ bill().branchPhone }}</p> }
      <hr />
      <p class="kv"><span>Bill</span><span>{{ bill().billNumber }}</span></p>
      <p class="kv"><span>Table</span><span>{{ bill().tableLabel }}</span></p>
      <p class="kv"><span>Date</span><span>{{ when() }}</span></p>
      @if (bill().createdBy) { <p class="kv"><span>Cashier</span><span>{{ bill().createdBy }}</span></p> }
      <hr />
      @for (i of bill().items; track $index) {
        <div class="line">
          <span class="d">{{ i.quantity }} × {{ i.description }}</span>
          <span class="a">{{ m(i.lineTotal) | money: bill().currency : bill().locale }}</span>
        </div>
      }
      <hr />
      <p class="kv"><span>Subtotal</span><span>{{ m(bill().subtotal) | money: bill().currency : bill().locale }}</span></p>
      @if (m(bill().serviceCharge) > 0) {
        <p class="kv"><span>Service ({{ bill().serviceChargeRate }}%)</span><span>{{ m(bill().serviceCharge) | money: bill().currency : bill().locale }}</span></p>
      }
      @if (m(bill().tax) > 0) {
        <p class="kv"><span>Tax ({{ bill().taxRate }}%{{ bill().taxInclusive ? ', incl.' : '' }})</span><span>{{ m(bill().tax) | money: bill().currency : bill().locale }}</span></p>
      }
      <p class="kv total"><span>TOTAL</span><span>{{ m(bill().total) | money: bill().currency : bill().locale }}</span></p>
      <hr />
      @for (p of completed(); track p.id) {
        <p class="kv"><span>Cash received</span><span>{{ m(p.tendered) | money: bill().currency : bill().locale }}</span></p>
        <p class="kv"><span>Change</span><span>{{ m(p.changeDue) | money: bill().currency : bill().locale }}</span></p>
      }
      <p class="kv"><span>Paid</span><span>{{ m(bill().paid) | money: bill().currency : bill().locale }}</span></p>
      @if (m(bill().remaining) > 0) {
        <p class="kv"><span>Balance due</span><span>{{ m(bill().remaining) | money: bill().currency : bill().locale }}</span></p>
      }
      <hr />
      <p class="c foot">{{ bill().receiptFooter || 'Thank you for dining with us!' }}</p>
      <p class="c tiny">Powered by DineCore</p>
    </div>
  `,
  styles: `
    dc-receipt .dc-receipt {
      position: fixed; left: -10000px; top: 0;
      width: 72mm; padding: 4mm; background: #fff; color: #000;
      font: 11px/1.35 'Courier New', ui-monospace, monospace;
    }
    .dc-receipt h1 { font: 700 15px/1.2 'Courier New', monospace; text-align: center; margin: 0 0 2px; letter-spacing: 0; }
    .dc-receipt p { margin: 0; }
    .dc-receipt .c { text-align: center; }
    .dc-receipt hr { border: 0; border-top: 1px dashed #000; margin: 6px 0; }
    .dc-receipt .kv, .dc-receipt .line { display: flex; justify-content: space-between; gap: 8px; }
    .dc-receipt .line .d { flex: 1; overflow-wrap: anywhere; }
    .dc-receipt .a, .dc-receipt .kv span:last-child { white-space: nowrap; }
    .dc-receipt .total { font-weight: 700; font-size: 13px; margin-top: 3px; }
    .dc-receipt .foot { margin-top: 4px; }
    .dc-receipt .tiny { font-size: 9px; margin-top: 4px; }

  `,
})
export class ReceiptComponent {
  readonly bill = input.required<BillDoc>();
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  print() {
    const receipt = this.host.querySelector('.dc-receipt');
    if (!receipt) return;
    const frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
    document.body.appendChild(frame);
    const doc = frame.contentDocument;
    const win = frame.contentWindow;
    if (!doc || !win) return frame.remove();
    doc.open();
    doc.write(`<!doctype html><html><head><meta charset="utf-8"><title>${this.bill().billNumber}</title><style>${PRINT_CSS}</style></head><body>${receipt.outerHTML}</body></html>`);
    doc.close();
    const cleanup = () => setTimeout(() => frame.remove(), 500);
    win.addEventListener('afterprint', cleanup, { once: true });
    setTimeout(() => {
      win.focus();
      win.print();
      cleanup();
    }, 50);
  }
  protected readonly m = toMinor;
  protected readonly when = computed(() => dateTimeIn(this.bill().paidAt ?? this.bill().createdAt, this.bill().timezone, this.bill().locale));
  protected readonly completed = computed(() => this.bill().payments.filter((p) => p.status === 'completed'));
}
