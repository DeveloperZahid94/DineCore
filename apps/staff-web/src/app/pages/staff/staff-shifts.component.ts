import { HttpClient, HttpParams } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { DatePipe } from '@angular/common';
import { firstValueFrom } from 'rxjs';
import { IconComponent, PagesComponent, paged } from '@dinecore/ui';
import { API_URL, AuthStore, BranchStore, ToastService } from '@dinecore/web-core';
import { opsError } from '../orders/ops-shared';
import { todayIn } from '../dashboard/shared/format';
import { downloadCsv } from '../dashboard/shared/csv';

interface ShiftsDoc {
  onShiftNow: number;
  people: { userId: string; name: string; roleName: string; shifts: number; minutes: number; days: number; onShift: boolean }[];
  shifts: { id: string; userId: string; name: string; startedAt: string; endedAt: string | null; minutes: number; note: string | null; endedBySomeoneElse: boolean }[];
}
type Preset = 'today' | '7d' | 'month';

/** Attendance: who worked when, hours per person; managers start or end someone's shift. */
@Component({
  selector: 'dc-staff-shifts',
  imports: [IconComponent, DatePipe, PagesComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="bar">
      <div class="presets" role="group" aria-label="Dates">
        @for (p of [['today', 'Today'], ['7d', 'Last 7 days'], ['month', 'This month']]; track p[0]) {
          <button type="button" [class.on]="preset() === p[0]" [attr.aria-pressed]="preset() === p[0]" (click)="setPreset($any(p[0]))">{{ p[1] }}</button>
        }
      </div>
      @if (canAssign()) {
        <label class="start-for">
          <span class="dc-sr-only">Start a shift for</span>
          <!-- Back to "Start a shift for…" after each pick, so it never shows a name that is not a choice. -->
          <select #pick class="dc-select" (change)="startFor(pick.value); pick.value = ''" [disabled]="busy()">
            <option value="">Start a shift for…</option>
            @for (s of offShift(); track s.id) { <option [value]="s.id">{{ s.fullName }}</option> }
          </select>
        </label>
      }
      <button type="button" class="dc-btn csv" (click)="exportCsv()" [disabled]="!doc()?.shifts?.length"><dc-icon name="download" [size]="15" />CSV</button>
    </div>

    @if (doc(); as d) {
      <div class="people">
        @for (p of d.people; track p.userId) {
          <article class="person" [class.on]="p.onShift">
            <header><strong>{{ p.name }}</strong>@if (p.onShift) { <span class="dc-badge dc-badge--brand">On shift</span> }</header>
            <span class="hours">{{ hours(p.minutes) }}</span>
            <small>{{ p.roleName }} · {{ p.shifts }} shift{{ p.shifts === 1 ? '' : 's' }} · {{ p.days }} day{{ p.days === 1 ? '' : 's' }}</small>
            @if (p.onShift && canAssign()) {
              <button type="button" class="dc-btn dc-btn--sm" (click)="endFor(p.userId, p.name)" [disabled]="busy()"><dc-icon name="logout" [size]="14" />End shift</button>
            }
          </article>
        } @empty {
          <p class="dc-faint none">No shifts in this period. Staff tap <b>Start shift</b> at the top of the app when they arrive.</p>
        }
      </div>

      @if (d.shifts.length) {
        <div class="dc-card dc-card--flush">
          <div class="dc-table-wrap">
            <table class="dc-table">
              <thead><tr><th scope="col">Person</th><th scope="col">Started</th><th scope="col">Ended</th><th scope="col" class="num">Hours</th><th scope="col">Note</th></tr></thead>
              <tbody>
                @for (s of shifts.items(); track s.id) {
                  <tr>
                    <td>{{ s.name }}</td>
                    <td>{{ s.startedAt | date: 'EEE d MMM, h:mm a' }}</td>
                    <td>@if (s.endedAt) { {{ s.endedAt | date: 'h:mm a' }}@if (s.endedBySomeoneElse) { <small class="dc-faint"> (by a manager)</small> } } @else { <span class="dc-badge dc-badge--brand">On shift</span> }</td>
                    <td class="num">{{ hours(s.minutes) }}</td>
                    <td class="dc-faint">{{ s.note }}</td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
          <dc-pages [of]="shifts" label="Shift pages" />
        </div>
      }
    } @else {
      <div class="dc-skeleton" style="height: 240px"></div>
    }
  `,
  styles: `
    :host { display: flex; flex-direction: column; gap: var(--dc-space-4); }
    .bar { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; .csv { margin-left: auto; min-height: 44px; } }
    .presets { display: flex; gap: 4px; padding: 4px; border-radius: 999px; border: 1px solid var(--dc-border); background: var(--dc-surface);
      button { min-height: 40px; padding: 0 14px; border: 0; border-radius: 999px; background: none; color: var(--dc-text-muted); font-weight: 800;
        font-size: var(--dc-text-sm); cursor: pointer; &.on { background: var(--dc-text); color: var(--dc-bg); } } }
    .start-for .dc-select { min-height: 44px; min-width: 200px; }
    .people { display: grid; gap: 10px; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); }
    .person { display: flex; flex-direction: column; gap: 4px; padding: 14px 16px; border-radius: var(--dc-radius-md);
      border: 1px solid var(--dc-border); background: var(--dc-glass);
      &.on { border-color: color-mix(in oklab, var(--dc-violet) 45%, transparent); }
      header { display: flex; justify-content: space-between; align-items: center; gap: 6px; }
      .hours { font: 600 var(--dc-text-xl) var(--dc-font-display); font-variant-numeric: tabular-nums; }
      small { font-size: var(--dc-text-xs); color: var(--dc-text-muted); }
      .dc-btn { align-self: flex-start; margin-top: 6px; } }
    .none { grid-column: 1 / -1; }
  `,
})
export class StaffShiftsComponent {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly toast = inject(ToastService);
  private readonly auth = inject(AuthStore);
  private readonly branches = inject(BranchStore);

  readonly staff = input<{ id: string; fullName: string; status: string; onShift: boolean; branchIds: string[] }[]>([]);

  protected readonly preset = signal<Preset>('today');
  protected readonly doc = signal<ShiftsDoc | null>(null);
  protected readonly shifts = paged(() => this.doc()?.shifts, () => this.preset());
  protected readonly busy = signal(false);
  protected readonly canAssign = computed(() => this.auth.can('service.assign'));
  protected readonly offShift = computed(() => {
    const b = this.branches.currentId();
    const on = new Set((this.doc()?.people ?? []).filter((p) => p.onShift).map((p) => p.userId));
    return this.staff().filter((s) => s.status === 'active' && !s.onShift && !on.has(s.id) && (!s.branchIds.length || (b && s.branchIds.includes(b))));
  });

  constructor() {
    effect(() => {
      this.branches.currentId();
      this.preset();
      untracked(() => void this.load());
    });
  }

  protected setPreset(p: Preset) {
    this.preset.set(p);
  }

  private range(): [string, string] {
    const tz = this.branches.current()?.timezone ?? 'UTC';
    const today = todayIn(tz);
    if (this.preset() === '7d') return [todayIn(tz, -6), today];
    if (this.preset() === 'month') return [`${today.slice(0, 8)}01`, today];
    return [today, today];
  }

  async load() {
    const b = this.branches.currentId();
    if (!b) return;
    const [from, to] = this.range();
    try {
      this.doc.set(await firstValueFrom(this.http.get<ShiftsDoc>(`${this.api}/api/v1/branches/${b}/shifts`,
        { params: new HttpParams().set('from', from).set('to', to) })));
    } catch (err) {
      this.toast.error(opsError(err));
    }
  }

  protected hours(min: number) {
    const h = Math.floor(min / 60);
    return h ? `${h}h ${String(min % 60).padStart(2, '0')}m` : `${min}m`;
  }

  protected async startFor(userId: string) {
    const b = this.branches.currentId();
    if (!userId || !b) return;
    await this.run(() => firstValueFrom(this.http.post(`${this.api}/api/v1/branches/${b}/shifts/start-for`, { userId })), 'Shift started');
  }

  protected async endFor(userId: string, name: string) {
    await this.run(() => firstValueFrom(this.http.post(`${this.api}/api/v1/staff/${userId}/shift/end`, { note: 'Ended by a manager' })),
      `${name}'s shift ended`);
  }

  private async run(fn: () => Promise<unknown>, ok: string) {
    this.busy.set(true);
    try {
      await fn();
      this.toast.success(ok);
      await this.load();
    } catch (err) {
      this.toast.error(opsError(err));
    } finally {
      this.busy.set(false);
    }
  }

  protected exportCsv() {
    const d = this.doc();
    if (!d) return;
    const [from, to] = this.range();
    downloadCsv(`dinecore-shifts-${from}_to_${to}.csv`, ['Person', 'Started', 'Ended', 'Minutes', 'Note'],
      d.shifts.map((s) => [s.name, s.startedAt, s.endedAt ?? '', s.minutes, s.note ?? '']));
  }
}
