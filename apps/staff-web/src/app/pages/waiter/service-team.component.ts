import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { IconComponent } from '@dinecore/ui';
import { API_URL, AuthStore, ToastService } from '@dinecore/web-core';
import { opsError, waitLabel } from '../orders/ops-shared';

export interface ServiceBoard {
  mode: 'auto' | 'manual';
  escalateSeconds: number;
  canAssign: boolean;
  canTake: boolean;
  me: { onShift: boolean; capacity: number; tables: { sessionId: string; tableLabel: string }[] };
  staff: { userId: string; name: string; role: string; roleName: string; startedAt: string; capacity: number;
           tables: { sessionId: string; label: string }[]; openCalls: number }[];
  unassigned: { sessionId: string; label: string; openedAt: string }[];
  /** Waiters of this branch (on shift or not) and anyone on shift. */
  assignable: { userId: string; name: string; roleName: string; onShift: boolean; capacity: number; load: number }[];
}

/** "Humza · 2/4 tables" or "Humza · off shift (starts their shift)". */
export function assignLabel(a: ServiceBoard['assignable'][number]): string {
  if (!a.onShift) return `${a.name} · off shift — starts their shift`;
  if (!a.capacity) return `${a.name} · ${a.roleName}`;
  return `${a.name} · ${a.load}/${a.capacity} tables${a.load >= a.capacity ? ' (full)' : ''}`;
}

/**
 * Who is on the floor right now: each person's tables against their limit,
 * tables nobody has yet, and (for managers) auto / manual assignment.
 */
@Component({
  selector: 'dc-service-team',
  imports: [FormsModule, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (board(); as b) {
      <section class="team dc-card" aria-label="Service team">
        <header class="t-head">
          <span class="dc-icon-tile dc-icon-tile--violet"><dc-icon name="users" [size]="16" /></span>
          <div class="t-title">
            <strong>Service team</strong>
            <span class="dc-faint">{{ waiters().length }} on the floor · {{ b.mode === 'auto' ? 'tables are shared out automatically' : 'tables are assigned by hand' }}</span>
          </div>
          @if (b.canAssign) {
            <div class="mode" role="radiogroup" aria-label="How tables are assigned">
              <button type="button" role="radio" [attr.aria-checked]="b.mode === 'auto'" [class.on]="b.mode === 'auto'" (click)="setMode('auto')" [disabled]="busy()">
                <dc-icon name="zap" [size]="14" />Auto</button>
              <button type="button" role="radio" [attr.aria-checked]="b.mode === 'manual'" [class.on]="b.mode === 'manual'" (click)="setMode('manual')" [disabled]="busy()">
                <dc-icon name="hand" [size]="14" />Manual</button>
            </div>
          }
        </header>

        @if (!b.staff.length) {
          <p class="empty"><dc-icon name="info" [size]="15" />Nobody is on shift, so {{ b.mode === 'auto' ? 'auto can’t give out tables yet' : 'tables wait for you' }}.
            Waiters tap <b>Start shift</b> at the top
            @if (b.canAssign) { — or give a table to any waiter below and their shift starts }.</p>
        } @else if (b.mode === 'auto' && !waitersOnShift()) {
          <p class="empty warn"><dc-icon name="warning" [size]="15" />No waiter is on shift, so new tables go to {{ names() }}.
            Give a table to a waiter (open the table → Waiter) and their shift starts.</p>
        }
        @if (b.staff.length) {
          <ul class="people">
            @for (p of b.staff; track p.userId) {
              <li [class.me]="p.userId === meId()" [class.full]="p.capacity > 0 && p.tables.length >= p.capacity">
                <span class="av" aria-hidden="true">{{ initials(p.name) }}</span>
                <span class="who">
                  <strong>{{ p.userId === meId() ? 'You' : p.name }}</strong>
                  <small>{{ p.roleName }} · {{ wait(p.startedAt) }}@if (p.openCalls) { · <span class="calls">{{ p.openCalls }} call{{ p.openCalls === 1 ? '' : 's' }}</span> }</small>
                </span>
                @if (p.capacity > 0) {
                  <span class="load" [attr.aria-label]="p.tables.length + ' of ' + p.capacity + ' tables'">
                    <span class="bar"><span [style.width.%]="(p.tables.length / p.capacity) * 100"></span></span>
                    <small>{{ p.tables.length }} of {{ p.capacity }} tables</small>
                    @if (p.tables.length) { <small class="which">{{ p.tables.length === 1 ? 'Table' : 'Tables' }} {{ labels(p.tables) }}</small> }
                  </span>
                } @else if (p.tables.length) {
                  <span class="load"><small class="which">{{ p.tables.length === 1 ? 'Table' : 'Tables' }} {{ labels(p.tables) }}</small><small>covering — no waiter free</small></span>
                } @else {
                  <small class="dc-faint">no tables</small>
                }
              </li>
            }
          </ul>
        }

        @if (b.unassigned.length) {
          <div class="waiting" role="group" aria-label="Tables without a waiter">
            <span class="w-title"><dc-icon name="warning" [size]="14" />No waiter yet</span>
            @for (u of b.unassigned; track u.sessionId) {
              <span class="w-table">
                <b>{{ u.label }}</b><small>{{ wait(u.openedAt) }}</small>
                @if (b.canAssign && b.assignable.length) {
                  <select class="dc-select" [attr.aria-label]="'Give table ' + u.label + ' to'" (change)="assign(u.sessionId, $any($event.target).value)">
                    <option value="">Give to…</option>
                    @if (onShift().length) {
                      <optgroup label="On shift">@for (a of onShift(); track a.userId) { <option [value]="a.userId">{{ label(a) }}</option> }</optgroup>
                    }
                    @if (offShift().length) {
                      <optgroup label="Not on shift yet">@for (a of offShift(); track a.userId) { <option [value]="a.userId">{{ label(a) }}</option> }</optgroup>
                    }
                  </select>
                } @else if (b.canTake) {
                  <button type="button" class="dc-btn dc-btn--sm" (click)="assign(u.sessionId, meId())" [disabled]="busy()">Take</button>
                }
              </span>
            }
          </div>
        }
      </section>
    }
  `,
  styles: `
    .team { display: flex; flex-direction: column; gap: 12px; padding: 14px 16px; margin-bottom: var(--dc-space-4); }
    .t-head { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
    .t-title { flex: 1; min-width: 180px; display: flex; flex-direction: column; span { font-size: var(--dc-text-xs); } }
    .mode { display: inline-flex; gap: 4px; padding: 4px; border-radius: 999px; border: 1px solid var(--dc-border); background: var(--dc-surface);
      button { display: inline-flex; align-items: center; gap: 6px; min-height: 36px; padding: 0 14px; border: 0; border-radius: 999px; cursor: pointer;
        background: none; color: var(--dc-text-muted); font: 800 var(--dc-text-xs) var(--dc-font-sans);
        &.on { background: var(--dc-text); color: var(--dc-bg); } } }
    .empty { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: var(--dc-text-sm); color: var(--dc-text-muted);
      &.warn { color: var(--dc-warning); } }
    .people { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); }
    .people li { display: flex; align-items: center; gap: 10px; padding: 8px 10px; border-radius: 14px; border: 1px solid var(--dc-border); background: var(--dc-surface);
      &.me { border-color: color-mix(in oklab, var(--dc-violet) 50%, transparent); }
      &.full .bar span { background: var(--dc-warning); } }
    .av { display: grid; place-items: center; width: 34px; height: 34px; flex: none; border-radius: 10px; font-weight: 900; font-size: var(--dc-text-xs);
      background: color-mix(in oklab, var(--dc-violet) 18%, transparent); color: var(--dc-violet); }
    .who { flex: 1; min-width: 0; display: flex; flex-direction: column;
      strong { font-size: var(--dc-text-sm); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      small { font-size: var(--dc-text-xs); color: var(--dc-text-faint); } .calls { color: var(--dc-warning); font-weight: 800; } }
    .load { display: flex; flex-direction: column; align-items: flex-end; gap: 3px; min-width: 76px;
      small { font-size: var(--dc-text-xs); color: var(--dc-text-muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
      .which { color: var(--dc-violet); font-weight: 700; } }
    .bar { width: 76px; height: 6px; border-radius: 999px; background: var(--dc-surface-3); overflow: hidden;
      span { display: block; height: 100%; border-radius: inherit; background: var(--dc-success); transition: width var(--dc-dur); } }
    .waiting { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 10px 12px; border-radius: 14px;
      border: 1px solid color-mix(in oklab, var(--dc-warning) 40%, transparent); background: color-mix(in oklab, var(--dc-warning) 8%, transparent); }
    .w-title { display: inline-flex; align-items: center; gap: 6px; font-size: var(--dc-text-xs); font-weight: 800; color: var(--dc-warning); margin-right: 4px; }
    .w-table { display: inline-flex; align-items: center; gap: 6px; padding: 4px 4px 4px 10px; border-radius: 999px; background: var(--dc-surface);
      border: 1px solid var(--dc-border); small { color: var(--dc-text-faint); font-size: var(--dc-text-xs); }
      .dc-select { min-height: 36px; width: auto; padding-top: 0; padding-bottom: 0; font-size: var(--dc-text-xs); } .dc-btn { min-height: 36px; } }
    @media (prefers-reduced-motion: reduce) { .bar span { transition: none; } }
  `,
})
export class ServiceTeamComponent {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly toast = inject(ToastService);
  private readonly auth = inject(AuthStore);

  readonly board = input<ServiceBoard | null>(null);
  readonly branchId = input.required<string>();
  readonly now = input(Date.now());
  readonly changed = output<void>();

  protected readonly busy = signal(false);
  protected readonly meId = computed(() => this.auth.user()?.id ?? '');
  protected readonly waiters = computed(() => this.board()?.staff ?? []);
  protected readonly onShift = computed(() => (this.board()?.assignable ?? []).filter((a) => a.onShift));
  protected readonly offShift = computed(() => (this.board()?.assignable ?? []).filter((a) => !a.onShift));
  protected readonly waitersOnShift = computed(() => this.waiters().filter((p) => p.capacity > 0).length);
  protected readonly names = computed(() => this.waiters().map((p) => (p.userId === this.meId() ? 'you' : p.name)).join(', '));
  protected readonly label = assignLabel;

  protected initials(name: string) {
    return name.split(/\s+/).map((p) => p[0]).slice(0, 2).join('').toUpperCase();
  }

  protected labels(t: { label: string }[]) {
    return t.map((x) => x.label).join(', ');
  }

  protected wait(iso: string) {
    return waitLabel(iso, this.now());
  }

  protected async setMode(mode: 'auto' | 'manual') {
    const b = this.board();
    if (!b || b.mode === mode) return;
    this.busy.set(true);
    try {
      const r = await firstValueFrom(this.http.put<{ assigned: number }>(`${this.api}/api/v1/branches/${this.branchId()}/assignment`,
        { mode, escalateSeconds: b.escalateSeconds }));
      this.toast.success(mode === 'auto'
        ? `Auto assignment on${r.assigned ? ` · ${r.assigned} table${r.assigned === 1 ? '' : 's'} shared out` : ''}`
        : 'Manual assignment: give tables from here or from each table');
      this.changed.emit();
    } catch (err) {
      this.toast.error(opsError(err));
    } finally {
      this.busy.set(false);
    }
  }

  protected async assign(sessionId: string, waiterId: string) {
    if (!waiterId) return;
    this.busy.set(true);
    try {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/sessions/${sessionId}/assign`, { waiterId }));
      const who = this.board()?.assignable.find((a) => a.userId === waiterId);
      this.toast.success(who && !who.onShift ? `${who.name}'s shift started · the table is theirs` : `Table given to ${who?.name ?? 'them'}`);
      this.changed.emit();
    } catch (err) {
      this.toast.error(opsError(err));
    } finally {
      this.busy.set(false);
    }
  }
}
