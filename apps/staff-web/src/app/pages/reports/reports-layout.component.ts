import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { AuthStore } from '@dinecore/web-core';
import { IconComponent, type IconName } from '@dinecore/ui';
import { ModulesStore, type ModuleCode } from '../../core/modules.store';
import { ReportFilters } from './books/report-filters';

interface ReportLink { path: string; label: string; icon: IconName; perm: string; module?: ModuleCode; exact?: boolean; group: string }

export const REPORT_LINKS: ReportLink[] = [
  { path: '/reports', label: 'Overview', icon: 'chart', perm: 'report.read', exact: true, group: 'Insights' },
  { path: '/reports/profit-loss', label: 'Profit & loss', icon: 'trend', perm: 'report.read', group: 'Accounts' },
  { path: '/reports/sales', label: 'Sales', icon: 'receipt', perm: 'report.read', group: 'Accounts' },
  { path: '/reports/items', label: 'Item sales', icon: 'utensils', perm: 'report.read', group: 'Accounts' },
  { path: '/reports/tax', label: 'Tax', icon: 'percent', perm: 'report.read', group: 'Accounts' },
  { path: '/reports/bills', label: 'Bill register', icon: 'book', perm: 'report.read', group: 'Accounts' },
  { path: '/reports/accounts', label: 'Accounts', icon: 'wallet', perm: 'report.read', group: 'Accounts' },
  { path: '/reports/expenses', label: 'Expenses', icon: 'coins', perm: 'expense.read', module: 'expenses', group: 'Accounts' },
  { path: '/reports/payroll', label: 'Payroll', icon: 'cash', perm: 'payroll.manage', module: 'payroll', group: 'People' },
  { path: '/reports/staff', label: 'Staff performance', icon: 'users', perm: 'report.read', group: 'People' },
];

/** Reports: a menu of plain, exportable reports beside the chosen one. */
@Component({
  selector: 'dc-reports-layout',
  imports: [RouterOutlet, RouterLink, RouterLinkActive, IconComponent],
  providers: [ReportFilters],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="wrap">
      <nav class="menu" aria-label="Reports">
        @for (g of groups(); track g.name) {
          <p class="g">{{ g.name }}</p>
          @for (l of g.links; track l.path) {
            <a [routerLink]="l.path" routerLinkActive="on" [routerLinkActiveOptions]="{ exact: !!l.exact }" #rla="routerLinkActive"
               [attr.aria-current]="rla.isActive ? 'page' : null"><dc-icon [name]="l.icon" [size]="17" /><span>{{ l.label }}</span></a>
          }
        }
      </nav>
      <div class="body"><router-outlet /></div>
    </div>
  `,
  styles: `
    .wrap { display: grid; grid-template-columns: minmax(0, 1fr); }
    .menu { display: flex; gap: 6px; overflow-x: auto; padding: 12px var(--dc-gutter) 0; scrollbar-width: none;
      &::-webkit-scrollbar { display: none; } }
    .g { display: none; }
    a { display: inline-flex; align-items: center; gap: 8px; flex: none; min-height: 44px; padding: 0 14px; border-radius: var(--dc-radius-pill);
      border: 1px solid var(--dc-border); color: var(--dc-text-muted); font-weight: 700; font-size: var(--dc-text-sm); text-decoration: none; white-space: nowrap;
      transition: background var(--dc-dur), color var(--dc-dur), border-color var(--dc-dur);
      &:hover { color: var(--dc-text); border-color: var(--dc-border-strong); }
      &.on { color: var(--dc-bg-raised); background: var(--dc-text); border-color: transparent; } }
    .body { min-width: 0; }
    @media (min-width: 1100px) {
      .wrap { grid-template-columns: 220px minmax(0, 1fr); }
      .menu { position: sticky; top: 72px; align-self: start; flex-direction: column; gap: 2px; padding: var(--dc-space-5) 0 var(--dc-space-5) var(--dc-gutter); overflow: visible; }
      .g { display: block; margin: 14px 12px 4px; color: var(--dc-text-faint); font-size: var(--dc-text-xs); font-weight: 800; text-transform: uppercase; letter-spacing: .06em;
        &:first-child { margin-top: 0; } }
      a { border: 0; border-radius: var(--dc-radius-md); min-height: 42px; &.on { background: var(--dc-surface-2, var(--dc-surface)); color: var(--dc-text); box-shadow: inset 3px 0 0 var(--dc-brand); } }
    }
    @media (prefers-reduced-motion: reduce) { a { transition: none; } }
    @media print { .menu { display: none; } }
  `,
})
export class ReportsLayoutComponent {
  private readonly auth = inject(AuthStore);
  private readonly modules = inject(ModulesStore);

  protected readonly groups = computed(() => {
    const links = REPORT_LINKS.filter((l) => this.auth.can(l.perm) && this.modules.has(l.module));
    const names = [...new Set(links.map((l) => l.group))];
    return names.map((name) => ({ name, links: links.filter((l) => l.group === name) }));
  });
}
