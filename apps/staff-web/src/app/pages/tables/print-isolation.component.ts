import { ChangeDetectionStrategy, Component, ViewEncapsulation } from '@angular/core';

/**
 * While mounted, printing shows ONLY elements marked .dc-print-root (the QR
 * cards) — the app shell, sidebar and toasts are hidden on paper.
 */
@Component({
  selector: 'dc-print-isolation',
  changeDetection: ChangeDetectionStrategy.OnPush,
  encapsulation: ViewEncapsulation.None,
  template: '',
  styles: `
    @media print {
      @page { size: A4; margin: 10mm; }
      html, body { background: #fff !important; }
      body * { visibility: hidden !important; }
      .dc-print-root, .dc-print-root * { visibility: visible !important; }
      .dc-print-root { position: absolute !important; inset: 0 auto auto 0 !important; width: 100% !important; }
    }
  `,
})
export class PrintIsolationComponent {}
