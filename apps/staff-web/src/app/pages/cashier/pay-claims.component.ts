import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, DestroyRef, effect, inject, output, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { toMinor } from '@dinecore/domain';
import type { StaffPayClaim } from '@dinecore/contracts';
import { IconComponent, MoneyPipe, SheetComponent } from '@dinecore/ui';
import { API_URL, BranchStore, RealtimeService, ToastService } from '@dinecore/web-core';
import { TenantFormat, debounce, opsError, waitLabel } from '../orders/ops-shared';

const REASONS = ['Nothing has arrived yet', 'The amount is different', 'Could not find this transaction'];

/**
 * Online payments guests say they made (scan to pay): the cashier checks the bank or
 * wallet app and confirms (an ordinary payment into that account) or says it did not arrive.
 */
@Component({
  selector: 'dc-pay-claims',
  imports: [FormsModule, IconComponent, MoneyPipe, SheetComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (claims().length) {
      <section class="claims" aria-live="polite" aria-label="Online payments to check">
        <h2><dc-icon name="qr" [size]="18" />Online payments to check <span class="count">{{ claims().length }}</span></h2>
        <p class="dc-faint">Check your {{ claims()[0].accountName }}{{ claims().length > 1 ? ' and other' : '' }} app: confirm only what has arrived.</p>
        <ul>
          @for (c of claims(); track c.id) {
            <li>
              <div class="what">
                <strong>Table {{ c.tableLabel }}</strong>
                <span class="amt">{{ minor(c.amount) | money: fmt.currency() : fmt.locale() }}</span>
                <span class="dc-faint">{{ c.optionLabel }} → {{ c.accountName }}{{ c.partLabel ? ' · ' + c.partLabel : '' }} · bill {{ c.billNumber }} · {{ wait(c.createdAt) }}</span>
                <span class="ref">{{ c.reference ? 'Transaction ID: ' + c.reference : 'No transaction ID given' }}</span>
              </div>
              <div class="acts">
                <button type="button" class="dc-btn dc-btn--sm" [disabled]="busy()" (click)="rejecting.set(c); reason.set(reasons[0])"><dc-icon name="close" [size]="14" />Not received</button>
                <button type="button" class="dc-btn dc-btn--primary dc-btn--sm" [disabled]="busy()" (click)="confirm(c)"><dc-icon name="check" [size]="14" />Received</button>
              </div>
            </li>
          }
        </ul>
      </section>
    }

    <dc-sheet [open]="!!rejecting()" label="Payment not received" (closed)="rejecting.set(null)">
      @if (rejecting(); as c) {
        <form class="sheet-form" (ngSubmit)="reject(c)">
          <h2>Not received from table {{ c.tableLabel }}?</h2>
          <p class="dc-muted">The guest sees your reason and can pay again or pay a member of staff.</p>
          <div class="chips" role="group" aria-label="Common reasons">
            @for (r of reasons; track r) { <button type="button" class="dc-btn dc-btn--sm" [class.dc-btn--primary]="reason() === r" (click)="reason.set(r)">{{ r }}</button> }
          </div>
          <label class="dc-field"><span>Reason the guest sees</span>
            <input class="dc-input" name="reason" maxlength="200" [ngModel]="reason()" (ngModelChange)="reason.set($event)" /></label>
          @if (error()) { <p class="dc-error" role="alert">{{ error() }}</p> }
          <div class="actions"><button type="button" class="dc-btn" (click)="rejecting.set(null)">Cancel</button>
            <button type="submit" class="dc-btn dc-btn--danger" [disabled]="busy() || reason().trim().length < 3">Tell the guest</button></div>
        </form>
      }
    </dc-sheet>
  `,
  styles: `
    .claims { margin-bottom: var(--dc-space-4); padding: var(--dc-space-4); border-radius: var(--dc-radius-lg);
      border: 1px solid color-mix(in oklab, var(--dc-info) 45%, transparent); background: color-mix(in oklab, var(--dc-info) 9%, var(--dc-bg-raised));
      h2 { display: flex; align-items: center; gap: 8px; margin: 0; font: 800 var(--dc-text-md) var(--dc-font-sans); }
      > p { margin: 4px 0 10px; font-size: var(--dc-text-xs); } }
    .count { min-width: 22px; padding: 1px 7px; border-radius: 999px; background: var(--dc-info); color: var(--dc-bg); font-size: var(--dc-text-xs); text-align: center; }
    ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
    li { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; padding: 10px 12px;
      border-radius: var(--dc-radius-md); background: var(--dc-surface-2); border: 1px solid var(--dc-border); }
    .what { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 12px; font-size: var(--dc-text-sm); }
    .amt { font-weight: 800; font-variant-numeric: tabular-nums; color: var(--dc-brand-2); }
    .ref { flex-basis: 100%; font-size: var(--dc-text-xs); color: var(--dc-text-muted); }
    .acts { display: flex; gap: 8px; }
    .sheet-form { display: grid; gap: 12px; padding: var(--dc-space-5); h2 { margin: 0; padding-right: 44px; } }
    .chips { display: flex; flex-wrap: wrap; gap: 6px; }
    .actions { display: flex; justify-content: flex-end; gap: 10px; }
  `,
})
export class PayClaimsComponent {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly branches = inject(BranchStore);
  private readonly toast = inject(ToastService);
  protected readonly fmt = inject(TenantFormat);
  protected readonly minor = toMinor;
  protected readonly reasons = REASONS;
  /** A claim was decided: the cashier's queue and bill need a reload. */
  readonly changed = output<void>();

  protected readonly claims = signal<StaffPayClaim[]>([]);
  protected readonly rejecting = signal<StaffPayClaim | null>(null);
  protected readonly reason = signal(REASONS[0]);
  protected readonly busy = signal(false);
  protected readonly error = signal('');
  private readonly now = signal(Date.now());

  constructor() {
    const reload = debounce(() => void this.load(), 200);
    const off = inject(RealtimeService).on(['payment.claimed', 'payment.claim.decided', 'payment.recorded', 'bill.generated'], reload);
    const tick = setInterval(() => this.now.set(Date.now()), 30_000);
    inject(DestroyRef).onDestroy(() => {
      off();
      clearInterval(tick);
    });
    effect(() => {
      this.branches.currentId();
      untracked(() => void this.load());
    });
  }

  private async load() {
    const b = this.branches.currentId();
    if (!b) return;
    try {
      this.claims.set(await firstValueFrom(this.http.get<StaffPayClaim[]>(`${this.api}/api/v1/branches/${b}/payment-claims`)));
    } catch {
      // The cashier screen shows its own errors; this panel just stays as it was.
    }
  }

  protected wait(iso: string) {
    return waitLabel(iso, this.now());
  }

  protected async confirm(c: StaffPayClaim) {
    this.busy.set(true);
    try {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/payment-claims/${c.id}/confirm`, {}));
      this.toast.success(`Table ${c.tableLabel}: online payment confirmed`);
      this.changed.emit();
    } catch (err) {
      this.toast.error(opsError(err));
    } finally {
      this.busy.set(false);
      await this.load();
    }
  }

  protected async reject(c: StaffPayClaim) {
    this.busy.set(true);
    this.error.set('');
    try {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/payment-claims/${c.id}/reject`, { reason: this.reason().trim() }));
      this.rejecting.set(null);
      this.toast.success(`Table ${c.tableLabel} has been told`);
      this.changed.emit();
    } catch (err) {
      this.error.set(opsError(err));
    } finally {
      this.busy.set(false);
      await this.load();
    }
  }
}
