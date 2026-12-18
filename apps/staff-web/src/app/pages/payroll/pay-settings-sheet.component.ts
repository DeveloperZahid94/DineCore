import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, effect, inject, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { IconComponent, SheetComponent } from '@dinecore/ui';
import { API_URL, BranchStore, ToastService } from '@dinecore/web-core';
import { TenantFormat, opsError } from '../orders/ops-shared';
import { cleanAmount } from '../expenses/expense-shared';
import { PAY_TYPE, type PayPerson, type PayType } from './payroll-shared';

interface SettingsDraft {
  payType: PayType; rate: string; overtimeAfter: string; overtimeRate: string; commissionPct: string; fiveStarBonus: string; paidLeavePerYear: string;
}

/** How one person is paid: rate, overtime, incentives, paid leave. Used by the pay run and the employees screen. */
@Component({
  selector: 'dc-pay-settings-sheet',
  imports: [FormsModule, IconComponent, SheetComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dc-sheet [open]="!!person()" [label]="'Pay for ' + (person()?.name ?? '')" (closed)="closed.emit()">
      @if (person(); as p) {
        <form class="form" (ngSubmit)="save()" novalidate>
          <h2>Pay for {{ p.name }}</h2>
          <div class="seg" role="radiogroup" aria-label="How they are paid">
            @for (t of payTypes; track t) {
              <button type="button" role="radio" [attr.aria-checked]="draft.payType === t" [class.on]="draft.payType === t" (click)="draft.payType = t">{{ payType[t].label }}</button>
            }
          </div>
          <label class="dc-field"><span>Rate ({{ fmt.currency() }} {{ payType[draft.payType].unit }})</span>
            <input class="dc-input" name="rate" inputmode="decimal" [(ngModel)]="draft.rate" placeholder="0" /></label>
          <div class="row2">
            <label class="dc-field"><span>Overtime after (hours a day)</span>
              <input class="dc-input" name="ota" inputmode="decimal" [(ngModel)]="draft.overtimeAfter" placeholder="No overtime" /></label>
            <label class="dc-field"><span>Overtime rate (per hour)</span>
              <input class="dc-input" name="otr" inputmode="decimal" [(ngModel)]="draft.overtimeRate" [placeholder]="draft.payType === 'hourly' ? 'Same as hourly rate' : '0'" /></label>
          </div>
          <h3>Incentives <small class="dc-faint">(optional)</small></h3>
          <div class="row2">
            <label class="dc-field"><span>Commission (% of their tables' sales)</span>
              <input class="dc-input" name="com" inputmode="decimal" [(ngModel)]="draft.commissionPct" placeholder="0" /></label>
            <label class="dc-field"><span>Bonus per 5-star review ({{ fmt.currency() }})</span>
              <input class="dc-input" name="five" inputmode="decimal" [(ngModel)]="draft.fiveStarBonus" placeholder="0" /></label>
          </div>
          <label class="dc-field"><span>Paid leave days per year</span>
            <input class="dc-input" name="pl" inputmode="decimal" [(ngModel)]="draft.paidLeavePerYear" placeholder="e.g. 14" />
            <small>Earned a little each day; shown on their dashboard as earned / taken / left.</small></label>
          <p class="dc-faint small">Changes apply to months that are not approved yet. Paid months never change.</p>
          <div class="actions"><button type="button" class="dc-btn" (click)="closed.emit()">Cancel</button>
            <button type="submit" class="dc-btn dc-btn--primary" [disabled]="busy()"><dc-icon name="save" [size]="16" />Save</button></div>
        </form>
      }
    </dc-sheet>
  `,
  styleUrl: './payroll-forms.scss',
})
export class PaySettingsSheetComponent {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly toast = inject(ToastService);
  private readonly branches = inject(BranchStore);
  protected readonly fmt = inject(TenantFormat);
  protected readonly payType = PAY_TYPE;
  protected readonly payTypes: PayType[] = ['monthly', 'daily', 'hourly'];

  readonly person = input<PayPerson | null>(null);
  readonly closed = output<void>();
  readonly saved = output<void>();

  protected readonly busy = signal(false);
  protected draft: SettingsDraft = this.blank();

  constructor() {
    void this.fmt.load();
    effect(() => {
      const p = this.person();
      if (p) this.draft = this.fromPerson(p);
    });
  }

  private blank(): SettingsDraft {
    return { payType: 'monthly', rate: '', overtimeAfter: '', overtimeRate: '', commissionPct: '', fiveStarBonus: '', paidLeavePerYear: '' };
  }

  private fromPerson(p: PayPerson): SettingsDraft {
    const s = p.pay;
    return s
      ? { payType: s.payType, rate: s.rate, overtimeAfter: s.overtimeAfter == null ? '' : String(s.overtimeAfter),
          overtimeRate: s.overtimeRate ?? '', commissionPct: s.commissionPct === '0.00' ? '' : s.commissionPct,
          fiveStarBonus: s.fiveStarBonus === '0.00' ? '' : s.fiveStarBonus,
          paidLeavePerYear: s.paidLeavePerYear ? String(s.paidLeavePerYear) : '' }
      : { ...this.blank(), payType: p.role === 'waiter' || p.role === 'chef' ? 'daily' : 'monthly' };
  }

  protected async save() {
    const p = this.person();
    const rate = cleanAmount(this.draft.rate);
    if (!p || !rate) return this.toast.error('Enter the pay rate.');
    this.busy.set(true);
    try {
      await firstValueFrom(this.http.put(`${this.api}/api/v1/staff/${p.userId}/pay`, {
        branchId: this.branches.currentId(), payType: this.draft.payType, rate,
        overtimeAfter: String(this.draft.overtimeAfter ?? '').trim() || null,
        overtimeRate: cleanAmount(this.draft.overtimeRate) ?? null,
        commissionPct: String(this.draft.commissionPct ?? '').trim() || null,
        fiveStarBonus: cleanAmount(this.draft.fiveStarBonus) ?? null,
        paidLeavePerYear: String(this.draft.paidLeavePerYear ?? '').trim() || null,
        version: p.pay?.version ?? null,
      }));
      this.toast.success(`Pay saved for ${p.name}`);
      this.saved.emit();
    } catch (err) {
      this.toast.error(opsError(err));
    } finally {
      this.busy.set(false);
    }
  }
}
