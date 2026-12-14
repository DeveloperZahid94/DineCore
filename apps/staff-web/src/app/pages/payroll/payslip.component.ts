import { ChangeDetectionStrategy, Component, ElementRef, computed, inject, input } from '@angular/core';
import { toMinor } from '@dinecore/domain';
import { MoneyPipe } from '@dinecore/ui';
import { ADJUST_KIND, PAY_TYPE, hoursLabel, type Payslip } from './payroll-shared';

/** Printed on white paper whatever the app theme (plain colours on purpose). */
const PRINT_CSS = `
  @page { size: A4; margin: 16mm; }
  html, body { margin: 0; background: #fff; }
  .slip { color: #111; font: 12px/1.45 system-ui, -apple-system, 'Segoe UI', sans-serif; }
  .slip h1 { font-size: 20px; margin: 0; } .slip h2 { font-size: 13px; margin: 18px 0 6px; text-transform: uppercase; letter-spacing: .06em; color: #555; }
  .slip .right { text-align: right; }
  .slip .top { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #111; padding-bottom: 10px; }
  .slip .muted { color: #666; } .slip .who { display: grid; grid-template-columns: 1fr 1fr; gap: 4px 24px; margin-top: 12px; }
  .slip table { width: 100%; border-collapse: collapse; } .slip td { padding: 6px 0; border-bottom: 1px solid #ddd; }
  .slip td.a { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
  .slip .net { display: flex; justify-content: space-between; margin-top: 14px; padding: 12px 14px; border: 2px solid #111; font-size: 16px; font-weight: 700; }
  .slip .sign { display: flex; justify-content: space-between; margin-top: 48px; } .slip .sign span { border-top: 1px solid #999; padding-top: 4px; width: 40%; text-align: center; color: #666; }
`;

@Component({
  selector: 'dc-payslip',
  imports: [MoneyPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @let s = slip();
    <div class="slip">
      <div class="top">
        <div><h1>{{ s.restaurant }}</h1><div class="muted">{{ s.branch }}</div></div>
        <div class="right"><strong>PAYSLIP</strong><div>{{ s.label }}</div>
          <div class="muted">{{ s.status === 'paid' ? 'Paid ' + (s.paidOn ?? '') + (s.method ? ' · ' + s.method : '') : 'Approved, not paid yet' }}</div></div>
      </div>
      <div class="who">
        <div><span class="muted">Name</span><br /><strong>{{ s.name }}</strong></div>
        <div><span class="muted">Role</span><br />{{ s.roleName }}</div>
        <div><span class="muted">Pay</span><br />{{ payType().label }} · {{ m(s.rate) | money: s.currency : s.locale }} {{ payType().unit }}</div>
        <div><span class="muted">Worked</span><br />{{ s.days }} day{{ s.days === 1 ? '' : 's' }} · {{ hours(s.hours) }}@if (s.overtimeHours > 0) { (overtime {{ hours(s.overtimeHours) }}) }
          @if (s.paidLeaveDays || s.unpaidLeaveDays) { <br /><span class="muted">Leave: {{ s.paidLeaveDays }} paid · {{ s.unpaidLeaveDays }} unpaid</span> }</div>
      </div>

      <h2>Earnings</h2>
      <table>
        <tr><td>Basic pay</td><td class="a">{{ m(s.basePay) | money: s.currency : s.locale }}</td></tr>
        @if (m(s.overtimePay)) { <tr><td>Overtime · {{ hours(s.overtimeHours) }}</td><td class="a">{{ m(s.overtimePay) | money: s.currency : s.locale }}</td></tr> }
        @if (m(s.commission)) { <tr><td>Commission · {{ s.detail.commissionPct }}% of {{ m(s.detail.sales) | money: s.currency : s.locale }} sales</td><td class="a">{{ m(s.commission) | money: s.currency : s.locale }}</td></tr> }
        @if (m(s.ratingBonus)) { <tr><td>5-star reviews · {{ s.detail.fiveStar }}</td><td class="a">{{ m(s.ratingBonus) | money: s.currency : s.locale }}</td></tr> }
        @if (m(s.leavePay)) { <tr><td>Paid leave · {{ s.paidLeaveDays }} day{{ s.paidLeaveDays === 1 ? '' : 's' }}</td><td class="a">{{ m(s.leavePay) | money: s.currency : s.locale }}</td></tr> }
        @for (a of bonuses(); track a.id) { <tr><td>Bonus@if (a.note) { · {{ a.note }} }</td><td class="a">{{ m(a.amount) | money: s.currency : s.locale }}</td></tr> }
        <tr><td><strong>Gross pay</strong></td><td class="a"><strong>{{ m(s.gross) | money: s.currency : s.locale }}</strong></td></tr>
      </table>

      @if (minus().length || m(s.leaveDeduction)) {
        <h2>Deductions</h2>
        <table>
          @if (m(s.leaveDeduction)) { <tr><td>Unpaid leave · {{ s.unpaidLeaveDays }} day{{ s.unpaidLeaveDays === 1 ? '' : 's' }}</td><td class="a">− {{ m(s.leaveDeduction) | money: s.currency : s.locale }}</td></tr> }
          @for (a of minus(); track a.id) {
            <tr><td>{{ kind[a.kind].label }}@if (a.note) { · {{ a.note }} }</td><td class="a">− {{ m(a.amount) | money: s.currency : s.locale }}</td></tr>
          }
        </table>
      }
      <div class="net"><span>Net pay</span><span>{{ m(s.net) | money: s.currency : s.locale }}</span></div>
      @if (m(s.carried)) { <p class="muted">Deductions were {{ m(s.carried) | money: s.currency : s.locale }} more than this month's pay.</p> }
      <div class="sign"><span>Employer</span><span>Received by {{ s.name }}</span></div>
    </div>
  `,
  host: { class: 'dc-theme-light' },
  // On screen: a paper-like preview using the light theme tokens.
  styles: `
    :host { display: block; border-radius: 14px; overflow: hidden; }
    .slip { padding: 22px 24px; background: var(--dc-surface); color: var(--dc-text); font-size: var(--dc-text-sm); }
    h1 { font-size: var(--dc-text-xl); margin: 0; }
    h2 { font-size: var(--dc-text-xs); margin: 18px 0 6px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--dc-text-muted); }
    .top { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; border-bottom: 2px solid var(--dc-text); padding-bottom: 10px; }
    .muted { color: var(--dc-text-muted); }
    .right { text-align: right; }
    .who { display: grid; grid-template-columns: 1fr 1fr; gap: 8px 24px; margin-top: 12px; }
    table { width: 100%; border-collapse: collapse; }
    td { padding: 7px 0; border-bottom: 1px solid var(--dc-border); }
    td.a { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
    .net { display: flex; justify-content: space-between; margin-top: 14px; padding: 12px 14px; border: 2px solid var(--dc-text);
      border-radius: 8px; font-size: var(--dc-text-lg); font-weight: 800; }
    .sign { display: flex; justify-content: space-between; margin-top: 40px;
      span { border-top: 1px solid var(--dc-border-strong); padding-top: 4px; width: 40%; text-align: center; color: var(--dc-text-muted); } }
  `,
})
export class PayslipComponent {
  readonly slip = input.required<Payslip>();
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  protected readonly m = toMinor;
  protected readonly kind = ADJUST_KIND;
  protected readonly hours = hoursLabel;
  protected readonly payType = computed(() => PAY_TYPE[this.slip().payType]);
  protected readonly bonuses = computed(() => this.slip().detail.adjustments.filter((a) => a.kind === 'bonus'));
  protected readonly minus = computed(() => this.slip().detail.adjustments.filter((a) => a.kind !== 'bonus'));

  /** Prints only the payslip, through a hidden frame (no app around it). */
  print() {
    const el = this.host.querySelector('.slip');
    if (!el) return;
    const frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
    document.body.appendChild(frame);
    const doc = frame.contentDocument;
    const win = frame.contentWindow;
    if (!doc || !win) return frame.remove();
    doc.open();
    doc.write(`<!doctype html><html><head><meta charset="utf-8"><title>Payslip ${this.slip().name} ${this.slip().label}</title><style>${PRINT_CSS}</style></head><body>${el.outerHTML}</body></html>`);
    doc.close();
    const cleanup = () => setTimeout(() => frame.remove(), 500);
    win.addEventListener('afterprint', cleanup, { once: true });
    setTimeout(() => {
      win.focus();
      win.print();
      cleanup();
    }, 50);
  }
}
