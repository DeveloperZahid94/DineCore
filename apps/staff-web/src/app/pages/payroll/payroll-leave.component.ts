import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, effect, inject, input, output, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { IconComponent, PagesComponent, paged } from '@dinecore/ui';
import { API_URL, BranchStore, ToastService } from '@dinecore/web-core';
import { opsError } from '../orders/ops-shared';
import { todayIn } from '../dashboard/shared/format';
import { LEAVE_KIND, LEAVE_STATUS, type Leave, type LeaveKind } from './payroll-shared';

interface LeaveDoc { pending: Leave[]; upcoming: Leave[]; recent: Leave[] }

/** Managers: approve or turn down leave requests, and record leave for someone. */
@Component({
  selector: 'dc-staff-leave',
  imports: [FormsModule, IconComponent, PagesComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (doc(); as d) {
      <section class="dc-card block">
        <header class="b-head"><h2>Waiting for you @if (d.pending.length) { <span class="count">{{ d.pending.length }}</span> }</h2>
          <button type="button" class="dc-btn dc-btn--sm" (click)="adding.set(!adding())" [attr.aria-expanded]="adding()"><dc-icon name="plus" [size]="14" />Add leave for someone</button></header>
        @if (adding()) {
          <form class="add" (ngSubmit)="add()" novalidate>
            <div class="row3">
              <label class="dc-field"><span>Person</span>
                <select class="dc-select" name="who" [ngModel]="who()" (ngModelChange)="who.set($event)">
                  <option value="">Choose…</option>
                  @for (s of staff(); track s.id) { <option [value]="s.id">{{ s.fullName }}</option> }
                </select></label>
              <label class="dc-field"><span>Kind</span>
                <select class="dc-select" name="kind" [ngModel]="kind()" (ngModelChange)="kind.set($event)">
                  @for (k of kinds; track k) { <option [value]="k">{{ leaveKind[k].label }}</option> }
                </select></label>
              <label class="dc-field"><span>From</span><input class="dc-input" type="date" name="from" [ngModel]="from()" (ngModelChange)="setFrom($event)" /></label>
              <label class="dc-field"><span>To</span><input class="dc-input" type="date" name="to" [min]="from()" [ngModel]="to()" (ngModelChange)="to.set($event)" /></label>
            </div>
            <label class="dc-field"><span>Note</span><input class="dc-input" name="note" maxlength="200" placeholder="Optional" [ngModel]="note()" (ngModelChange)="note.set($event)" /></label>
            <div class="actions"><button type="button" class="dc-btn" (click)="adding.set(false)">Cancel</button>
              <button type="submit" class="dc-btn dc-btn--primary" [disabled]="!who() || busy()">Add (approved)</button></div>
          </form>
        }
        <ul class="list">
          @for (l of pending.items(); track l.id) {
            <li class="pending">
              <span class="ic" aria-hidden="true">{{ leaveKind[l.kind].icon }}</span>
              <span class="t"><strong>{{ l.name }} · {{ leaveKind[l.kind].label }} · {{ l.days }} day{{ l.days === 1 ? '' : 's' }}</strong>
                <small>{{ l.from }}@if (l.to !== l.from) { → {{ l.to }} }@if (l.note) { · “{{ l.note }}” }</small></span>
              @if (l.mine) { <span class="dc-faint small">Your own request — the owner decides</span> }
              @else {
                <button type="button" class="dc-btn dc-btn--sm" (click)="decide(l, false)" [disabled]="busy()">Turn down</button>
                <button type="button" class="dc-btn dc-btn--primary dc-btn--sm" (click)="decide(l, true)" [disabled]="busy()"><dc-icon name="check" [size]="14" />Approve</button>
              }
            </li>
          } @empty { <li class="dc-faint none">No requests waiting.</li> }
        </ul>
        <dc-pages [of]="pending" label="Leave pages" />
      </section>

      <section class="dc-card block">
        <header class="b-head"><h2>Coming up</h2></header>
        <ul class="list">
          @for (l of upcoming.items(); track l.id) {
            <li><span class="ic" aria-hidden="true">{{ leaveKind[l.kind].icon }}</span>
              <span class="t"><strong>{{ l.name }} · {{ l.days }} day{{ l.days === 1 ? '' : 's' }}</strong><small>{{ leaveKind[l.kind].label }} · {{ l.from }}@if (l.to !== l.from) { → {{ l.to }} }</small></span>
              <span class="dc-badge {{ leaveStatus[l.status].badge }}">{{ leaveStatus[l.status].label }}</span></li>
          } @empty { <li class="dc-faint none">Nobody is off soon.</li> }
        </ul>
        <dc-pages [of]="upcoming" label="Leave pages" />
        @if (d.recent.length) {
          <h3 class="sub">Earlier</h3>
          <ul class="list">
            @for (l of recent.items(); track l.id) {
              <li><span class="ic" aria-hidden="true">{{ leaveKind[l.kind].icon }}</span>
                <span class="t"><strong>{{ l.name }} · {{ l.days }} day{{ l.days === 1 ? '' : 's' }}</strong><small>{{ l.from }} · decided by {{ l.decidedBy ?? '—' }}</small></span>
                <span class="dc-badge {{ leaveStatus[l.status].badge }}">{{ leaveStatus[l.status].label }}</span></li>
            }
          </ul>
        <dc-pages [of]="recent" label="Leave pages" />
        }
      </section>
    } @else {
      <div class="dc-skeleton" style="height: 220px"></div>
    }
  `,
  styles: `
    :host { display: grid; gap: var(--dc-space-4); grid-template-columns: 1fr; }
    @media (min-width: 1100px) { :host { grid-template-columns: 1.3fr 1fr; align-items: start; } }
    .b-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: var(--dc-space-3);
      h2 { display: flex; align-items: center; gap: 8px; font-size: var(--dc-text-lg); } .dc-btn { min-height: 40px; } }
    .count { display: inline-grid; place-items: center; min-width: 24px; height: 24px; padding: 0 6px; border-radius: 999px;
      background: var(--dc-warning); color: var(--dc-bg); font-size: var(--dc-text-xs); font-weight: 900; }
    .add { display: flex; flex-direction: column; gap: var(--dc-space-3); padding: var(--dc-space-4); margin-bottom: var(--dc-space-3);
      border-radius: var(--dc-radius-md); border: 1px solid var(--dc-border); background: var(--dc-surface-2);
      .dc-input, .dc-select { min-height: 44px; } }
    .row3 { display: grid; gap: var(--dc-space-3); grid-template-columns: repeat(auto-fit, minmax(min(150px, 100%), 1fr)); }
    .actions { display: flex; gap: 8px; justify-content: flex-end; .dc-btn { min-height: 44px; } }
    .list { list-style: none; margin: 0; padding: 0;
      li { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; padding: 10px 0; border-top: 1px solid var(--dc-border); }
      li.pending .t strong { color: var(--dc-text); }
      .ic { font-size: 1.3rem; } .t { flex: 1; min-width: 180px; display: flex; flex-direction: column;
        small { color: var(--dc-text-faint); font-size: var(--dc-text-xs); } }
      .dc-btn { min-height: 40px; } }
    .sub { font: 800 var(--dc-text-sm) var(--dc-font-sans); color: var(--dc-text-muted); margin: var(--dc-space-3) 0 4px; }
    .small { font-size: var(--dc-text-xs); } .none { padding: 10px 0; font-size: var(--dc-text-sm); }
  `,
})
export class StaffLeaveComponent {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly toast = inject(ToastService);
  private readonly branches = inject(BranchStore);

  readonly staff = input<{ id: string; fullName: string; status: string; isSelf: boolean }[]>([]);
  readonly pendingCount = output<number>();

  protected readonly leaveKind = LEAVE_KIND;
  protected readonly leaveStatus = LEAVE_STATUS;
  protected readonly kinds: LeaveKind[] = ['paid', 'sick', 'unpaid'];
  protected readonly doc = signal<LeaveDoc | null>(null);
  protected readonly pending = paged(() => this.doc()?.pending);
  protected readonly upcoming = paged(() => this.doc()?.upcoming);
  protected readonly recent = paged(() => this.doc()?.recent);
  protected readonly busy = signal(false);
  protected readonly adding = signal(false);
  protected readonly who = signal('');
  protected readonly kind = signal<LeaveKind>('sick');
  protected readonly from = signal(todayIn(this.branches.current()?.timezone ?? 'UTC'));
  protected readonly to = signal(todayIn(this.branches.current()?.timezone ?? 'UTC'));
  protected readonly note = signal('');

  constructor() {
    effect(() => {
      this.branches.currentId();
      untracked(() => void this.load());
    });
  }

  async load() {
    const b = this.branches.currentId();
    if (!b) return;
    try {
      const d = await firstValueFrom(this.http.get<LeaveDoc>(`${this.api}/api/v1/branches/${b}/leave`));
      this.doc.set(d);
      this.pendingCount.emit(d.pending.filter((l) => !l.mine).length);
    } catch (err) {
      this.toast.error(opsError(err));
    }
  }

  protected setFrom(v: string) {
    this.from.set(v);
    if (this.to() < v) this.to.set(v);
  }

  protected async decide(l: Leave, approve: boolean) {
    await this.run(() => firstValueFrom(this.http.post(`${this.api}/api/v1/leave/${l.id}/decide`, { version: l.version, approve })),
      approve ? `${l.name}'s leave approved` : `${l.name}'s request turned down`);
  }

  protected async add() {
    const b = this.branches.currentId();
    if (!b || !this.who()) return;
    const ok = await this.run(() => firstValueFrom(this.http.post(`${this.api}/api/v1/leave`, {
      userId: this.who(), branchId: b, kind: this.kind(), from: this.from(), to: this.to(), note: this.note().trim() || null,
    })), 'Leave added');
    if (ok) {
      this.adding.set(false);
      this.who.set('');
      this.note.set('');
    }
  }

  private async run(fn: () => Promise<unknown>, msg: string) {
    this.busy.set(true);
    try {
      await fn();
      this.toast.success(msg);
      await this.load();
      return true;
    } catch (err) {
      this.toast.error(opsError(err));
      return false;
    } finally {
      this.busy.set(false);
    }
  }
}
