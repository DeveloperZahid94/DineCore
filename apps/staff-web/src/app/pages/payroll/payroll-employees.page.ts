import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { toMinor } from '@dinecore/domain';
import { IconComponent, MoneyPipe } from '@dinecore/ui';
import { API_URL, BranchStore } from '@dinecore/web-core';
import { TenantFormat, opsError } from '../orders/ops-shared';
import { PaySettingsSheetComponent } from './pay-settings-sheet.component';
import { PayrollContext } from './payroll-context';
import { PAY_TYPE, type PayPerson } from './payroll-shared';

/** Everyone on this branch and how they are paid. Search comes from the payroll top bar (?q=). */
@Component({
  selector: 'dc-payroll-employees',
  imports: [IconComponent, MoneyPipe, PaySettingsSheetComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="dc-page">
      <header class="p-head">
        <div><h1>Employees</h1><p class="dc-muted">How each person is paid. People without pay settings are not on the payroll.</p></div>
        <div class="seg" role="radiogroup" aria-label="Show">
          @for (f of filters; track f.code) {
            <button type="button" role="radio" [attr.aria-checked]="show() === f.code" [class.on]="show() === f.code" (click)="setShow(f.code)">
              {{ f.label }} <b>{{ count(f.code) }}</b></button>
          }
        </div>
      </header>
      @if (q()) {
        <p class="query">Results for <strong>“{{ q() }}”</strong> <button type="button" class="dc-btn dc-btn--ghost dc-btn--sm" (click)="clearQ()">Clear</button></p>
      }
      @if (error()) { <p class="dc-alert" role="alert">{{ error() }}</p> }

      <div class="cards" [class.dim]="loading()">
        @for (p of shown(); track p.userId) {
          <article class="emp dc-card" [class.nopay]="!p.pay">
            <span class="av" aria-hidden="true">{{ initials(p.name) }}</span>
            <div class="who"><strong>{{ p.name }}</strong><small>{{ p.roleName }}@if (p.status !== 'active') { · {{ p.status }} }</small></div>
            @if (p.pay; as s) {
              <dl>
                <div><dt>{{ payType[s.payType].label }}</dt><dd>{{ minor(s.rate) | money: fmt.currency() : fmt.locale() }} <small>{{ payType[s.payType].unit }}</small></dd></div>
                <div><dt>Overtime</dt><dd>{{ s.overtimeAfter ? 'after ' + s.overtimeAfter + 'h' : 'None' }}</dd></div>
                <div><dt>Incentives</dt><dd>{{ incentives(s.commissionPct, s.fiveStarBonus) }}</dd></div>
                <div><dt>Paid leave</dt><dd>{{ s.paidLeavePerYear ? s.paidLeavePerYear + ' days / yr' : '—' }}</dd></div>
              </dl>
            } @else {
              <p class="none"><dc-icon name="alert" [size]="15" />No pay set — not on the payroll</p>
            }
            <button type="button" class="dc-btn dc-btn--sm" [class.dc-btn--primary]="!p.pay" (click)="editing.set(p)">
              <dc-icon [name]="p.pay ? 'edit' : 'plus'" [size]="14" />{{ p.pay ? 'Edit pay' : 'Set pay' }}</button>
          </article>
        } @empty {
          <div class="dc-empty"><span class="icon"><dc-icon name="users" [size]="36" /></span><strong>Nobody here</strong>
            <p>{{ q() ? 'No one matches your search.' : 'People assigned to this branch appear here.' }}</p></div>
        }
      </div>
    </section>
    <dc-pay-settings-sheet [person]="editing()" (closed)="editing.set(null)" (saved)="onSaved()" />
  `,
  styles: `
    .p-head { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; margin-bottom: var(--dc-space-4);
      > div:first-child { flex: 1 1 260px; } h1 { font-size: var(--dc-text-xl); } p { margin: 2px 0 0; } }
    .seg { display: inline-flex; gap: 4px; padding: 4px; border-radius: var(--dc-radius-pill); border: 1px solid var(--dc-border); background: var(--dc-surface);
      button { min-height: 40px; padding: 0 14px; border: 0; border-radius: var(--dc-radius-pill); background: none; color: var(--dc-text-muted); font: 700 var(--dc-text-sm) var(--dc-font-sans); cursor: pointer;
        b { margin-left: 4px; color: var(--dc-text-faint); } &.on { background: var(--dc-text); color: var(--dc-bg); b { color: inherit; } } } }
    .query { display: flex; align-items: center; gap: 8px; margin: 0 0 var(--dc-space-3); color: var(--dc-text-muted); }
    .cards { display: grid; gap: var(--dc-space-3); grid-template-columns: repeat(auto-fill, minmax(min(320px, 100%), 1fr)); transition: opacity var(--dc-dur); }
    .dim { opacity: 0.6; }
    .emp { display: grid; grid-template-columns: auto 1fr; gap: var(--dc-space-3); align-content: start; padding: var(--dc-space-4);
      &.nopay { border-style: dashed; }
      .av { display: grid; place-items: center; width: 44px; height: 44px; border-radius: 50%; background: var(--dc-surface-3); font-weight: 800; }
      .who { display: flex; flex-direction: column; justify-content: center; min-width: 0; small { color: var(--dc-text-faint); } }
      dl { grid-column: 1 / -1; margin: 0; display: grid; grid-template-columns: 1fr 1fr; gap: 8px;
        div { padding: 8px 10px; border-radius: var(--dc-radius-sm); background: var(--dc-surface-2); }
        dt { font-size: var(--dc-text-xs); font-weight: 800; color: var(--dc-text-faint); }
        dd { margin: 0; font-weight: 700; font-variant-numeric: tabular-nums; small { color: var(--dc-text-faint); font-weight: 500; } } }
      .none { grid-column: 1 / -1; display: flex; align-items: center; gap: 6px; margin: 0; color: var(--dc-warning); font-size: var(--dc-text-sm); font-weight: 700; }
      .dc-btn { grid-column: 1 / -1; justify-self: start; min-height: 40px; } }
    @media (prefers-reduced-motion: reduce) { .cards { transition: none; } }
  `,
})
export class PayrollEmployeesPage {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly branches = inject(BranchStore);
  private readonly router = inject(Router);
  private readonly ctx = inject(PayrollContext);
  protected readonly fmt = inject(TenantFormat);
  protected readonly minor = toMinor;
  protected readonly payType = PAY_TYPE;
  protected readonly filters = [
    { code: 'all', label: 'All' }, { code: 'paid', label: 'On payroll' }, { code: 'nopay', label: 'No pay set' },
  ] as const;

  private readonly query = toSignal(inject(ActivatedRoute).queryParamMap, { requireSync: true });
  protected readonly q = computed(() => (this.query().get('q') ?? '').trim());
  protected readonly show = computed(() => (this.query().get('show') as 'all' | 'paid' | 'nopay' | null) ?? 'all');
  protected readonly people = signal<PayPerson[]>([]);
  protected readonly loading = signal(false);
  protected readonly error = signal('');
  protected readonly editing = signal<PayPerson | null>(null);

  private readonly matching = computed(() => {
    const q = this.q().toLowerCase();
    return this.people().filter((p) => !q || p.name.toLowerCase().includes(q) || p.roleName.toLowerCase().includes(q));
  });
  protected readonly shown = computed(() => this.matching().filter((p) =>
    this.show() === 'all' || (this.show() === 'paid' ? !!p.pay : !p.pay)));

  constructor() {
    void this.fmt.load();
    effect(() => {
      this.branches.currentId();
      untracked(() => void this.load());
    });
  }

  async load() {
    const b = this.branches.currentId();
    if (!b) return;
    this.loading.set(true);
    this.error.set('');
    try {
      this.people.set(await firstValueFrom(this.http.get<PayPerson[]>(`${this.api}/api/v1/branches/${b}/pay-settings`)));
    } catch (err) {
      this.error.set(opsError(err));
    } finally {
      this.loading.set(false);
    }
  }

  protected count(code: 'all' | 'paid' | 'nopay') {
    const list = this.matching();
    return code === 'all' ? list.length : list.filter((p) => (code === 'paid' ? !!p.pay : !p.pay)).length;
  }
  protected setShow(code: string) {
    void this.router.navigate([], { queryParams: { show: code === 'all' ? null : code }, queryParamsHandling: 'merge', replaceUrl: true });
  }
  protected clearQ() {
    void this.router.navigate([], { queryParams: { q: null }, queryParamsHandling: 'merge', replaceUrl: true });
  }
  protected initials(name: string) {
    return name.split(/\s+/).map((p) => p[0]).slice(0, 2).join('').toUpperCase();
  }
  protected incentives(pct: string, five: string) {
    const parts = [toMinor(pct) ? `${pct}% sales` : '', toMinor(five) ? `5★ bonus` : ''].filter(Boolean);
    return parts.length ? parts.join(' · ') : 'None';
  }
  protected async onSaved() {
    this.editing.set(null);
    await this.load();
    void this.ctx.reload();
  }
}
