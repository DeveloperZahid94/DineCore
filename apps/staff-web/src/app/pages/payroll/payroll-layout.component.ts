import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { IconComponent, type IconName } from '@dinecore/ui';
import { AuthStore, BranchStore } from '@dinecore/web-core';
import { homeFor } from '../../core/guards';
import { PayrollContext } from './payroll-context';

interface PayNav { path: string; label: string; icon: IconName; exact?: boolean; badge?: () => number }

/**
 * The payroll workspace: its own menu and top bar, with a way back to the
 * restaurant app. Every payroll screen is a child route of this layout.
 */
@Component({
  selector: 'dc-payroll-layout',
  imports: [RouterOutlet, RouterLink, RouterLinkActive, IconComponent],
  providers: [PayrollContext],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <aside class="side" [class.open]="drawer()" aria-label="Payroll menu">
      <a class="back" [routerLink]="home()"><dc-icon name="arrowRight" [size]="16" class="flip" />Back to DineCore</a>
      <div class="brand">
        <span class="mark" aria-hidden="true"><dc-icon name="cash" [size]="22" /></span>
        <span class="bt"><strong>Payroll</strong><small>{{ auth.user()?.tenantName }}</small></span>
      </div>
      <nav>
        @for (n of nav; track n.path) {
          <a [routerLink]="n.path" routerLinkActive="active" [routerLinkActiveOptions]="{ exact: !!n.exact }" #rla="routerLinkActive"
             [attr.aria-current]="rla.isActive ? 'page' : null" (click)="drawer.set(false)">
            <dc-icon [name]="n.icon" [size]="18" /><span>{{ n.label }}</span>
            @if (n.badge && n.badge()) { <b class="badge">{{ n.badge() }}</b> }
          </a>
        }
      </nav>
      <div class="side-foot">
        <a routerLink="/payroll/runs/{{ ctx.thisMonth() }}" class="cta" (click)="drawer.set(false)"><dc-icon name="plus" [size]="16" />Run this month's payroll</a>
        <p>Pay is worked out from shifts. Paid salaries are recorded in Expenses → Salaries.</p>
      </div>
    </aside>
    <button type="button" class="scrim" [class.show]="drawer()" aria-label="Close menu" (click)="drawer.set(false)"></button>

    <div class="main">
      <header class="top">
        <button type="button" class="dc-btn dc-btn--ghost dc-btn--icon burger" aria-label="Open payroll menu" (click)="drawer.set(true)"><dc-icon name="menu" /></button>
        <form class="search" role="search" (submit)="search($event)">
          <dc-icon name="search" [size]="16" />
          <input type="search" name="q" placeholder="Search employee" aria-label="Search employee" [value]="q()" (input)="q.set($any($event.target).value)" />
        </form>
        <div class="right">
          @if (branches.branches().length > 1) {
            <label class="branch"><dc-icon name="store" [size]="16" /><span class="dc-sr-only">Branch</span>
              <select [value]="branches.currentId()" (change)="branches.select($any($event.target).value)">
                @for (b of branches.branches(); track b.id) { <option [value]="b.id">{{ b.name }}</option> }
              </select></label>
          } @else if (branches.current()) {
            <span class="branch"><dc-icon name="store" [size]="16" />{{ branches.current()?.name }}</span>
          }
          <a class="icon-btn" routerLink="/payroll/approvals" aria-label="Approvals" title="Approvals">
            <dc-icon name="bell" [size]="18" />@if (ctx.todoCount()) { <i class="dot"></i> }</a>
          <span class="avatar" [title]="auth.user()?.fullName ?? ''">{{ initials() }}</span>
        </div>
      </header>
      <div class="content"><router-outlet /></div>
    </div>
  `,
  styleUrl: './payroll-layout.component.scss',
})
export class PayrollLayoutComponent {
  protected readonly auth = inject(AuthStore);
  protected readonly branches = inject(BranchStore);
  protected readonly ctx = inject(PayrollContext);
  private readonly router = inject(Router);

  protected readonly drawer = signal(false);
  protected readonly q = signal('');
  protected readonly home = computed(() => homeFor(this.auth));
  protected readonly initials = computed(() =>
    (this.auth.user()?.fullName ?? '?').split(/\s+/).map((p) => p[0]).slice(0, 2).join('').toUpperCase());

  protected readonly nav: PayNav[] = [
    { path: '/payroll', label: 'Home', icon: 'dashboard', exact: true },
    { path: '/payroll/runs', label: 'Pay runs', icon: 'calendar', badge: () => (this.ctx.overview()?.todo.toApprove.length ?? 0) + (this.ctx.overview()?.todo.toPay.length ?? 0) },
    { path: '/payroll/employees', label: 'Employees', icon: 'users', badge: () => this.ctx.overview()?.staff.withoutPay ?? 0 },
    { path: '/payroll/approvals', label: 'Leave approvals', icon: 'checkCircle', badge: () => this.ctx.overview()?.todo.pendingLeave ?? 0 },
    { path: '/payroll/adjustments', label: 'Bonuses & advances', icon: 'coins' },
    { path: '/payroll/reports', label: 'Reports', icon: 'chart' },
  ];

  protected search(e: Event) {
    e.preventDefault();
    void this.router.navigate(['/payroll/employees'], { queryParams: { q: this.q().trim() || null } });
  }
}
