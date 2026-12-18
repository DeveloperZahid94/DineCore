import { ChangeDetectionStrategy, Component, OnInit, computed, inject, signal } from '@angular/core';
import { DatePipe, DecimalPipe, JsonPipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { CountUpDirective, IconComponent, PAGE_SIZE, PagerComponent, RevealDirective, SheetComponent, SpotlightDirective, ThemeToggleComponent } from '@dinecore/ui';
import { ToastService, errorMessage } from '@dinecore/web-core';
import { BackupsComponent } from './backups.component';
import { BillingComponent } from './billing.component';
import { InvoiceListComponent } from './invoice-list.component';
import { MigrationsComponent } from './migrations.component';
import { NewTenantComponent } from './new-tenant.component';
import { NoticesComponent } from './notices.component';
import { PlansComponent } from './plans.component';
import { SqlEditorComponent } from './sql-editor.component';
import { TenantDetailComponent } from './tenant-detail.component';
import { PlatformAuth } from './platform-auth';
import {
  PlatformApi, SUBSCRIPTION_BADGE, SUBSCRIPTION_LABEL, money, moneyLines,
  type AuditRow, type Invoice, type Overview, type Plan, type TenantRow,
} from './platform-api';

type Tab = 'overview' | 'tenants' | 'billing' | 'plans' | 'audit' | 'sql' | 'backups' | 'migrations' | 'notices';

@Component({
  selector: 'dc-console',
  imports: [
    FormsModule, RouterLink, DatePipe, DecimalPipe, JsonPipe, SheetComponent, IconComponent, CountUpDirective, SpotlightDirective, RevealDirective,
    PagerComponent, ThemeToggleComponent, NoticesComponent, BackupsComponent, MigrationsComponent, SqlEditorComponent, BillingComponent, InvoiceListComponent, NewTenantComponent, PlansComponent, TenantDetailComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './console.page.html',
  styleUrl: './console.page.scss',
})
export class ConsolePage implements OnInit {
  private readonly api = inject(PlatformApi);
  private readonly toast = inject(ToastService);
  private readonly router = inject(Router);
  protected readonly auth = inject(PlatformAuth);

  protected readonly tabs: { id: Tab; label: string; icon: 'dashboard' | 'store' | 'wallet' | 'layers' | 'audit' | 'database' | 'archive' | 'server' | 'bell' }[] = [
    { id: 'overview', label: 'Overview', icon: 'dashboard' },
    { id: 'tenants', label: 'Restaurants', icon: 'store' },
    { id: 'billing', label: 'Billing', icon: 'wallet' },
    { id: 'plans', label: 'Plans', icon: 'layers' },
    { id: 'notices', label: 'Messages', icon: 'bell' },
    { id: 'audit', label: 'Audit log', icon: 'audit' },
    { id: 'sql', label: 'SQL', icon: 'database' },
    { id: 'backups', label: 'Backups', icon: 'archive' },
    { id: 'migrations', label: 'Migrations', icon: 'server' },
  ];
  protected readonly tab = signal<Tab>('overview');
  protected readonly overview = signal<Overview | null>(null);
  protected readonly attention = signal<Invoice[]>([]);
  protected readonly attentionTitle = signal('Needs attention');
  protected readonly tenants = signal<TenantRow[]>([]);
  protected readonly total = signal(0);
  protected readonly plans = signal<Plan[]>([]);
  protected readonly audit = signal<AuditRow[]>([]);
  protected readonly selectedId = signal<string | null>(null);
  protected readonly creating = signal(false);

  protected search = '';
  protected status = '';
  protected readonly tenantPage = signal(1);
  protected readonly auditPage = signal(1);
  protected readonly auditTotal = signal(0);
  protected readonly pageSize = PAGE_SIZE;
  protected readonly past = (at: string) => new Date(at).getTime() < Date.now();

  protected readonly subLabel = SUBSCRIPTION_LABEL;
  protected readonly subBadge = SUBSCRIPTION_BADGE;
  protected readonly lines = moneyLines;
  protected readonly money = money;

  protected readonly activeShare = computed(() => {
    const o = this.overview();
    return o && o.tenants ? Math.round((o.activeTenants / o.tenants) * 100) : 0;
  });
  protected readonly selectedName = computed(() => this.tenants().find((t) => t.id === this.selectedId())?.name ?? 'Restaurant');

  async ngOnInit() {
    await Promise.all([this.loadOverview(), this.loadTenants(), this.loadPlans()]);
  }

  protected async show(tab: Tab) {
    this.tab.set(tab);
    if (tab === 'audit') await this.goAudit(1);
    if (tab === 'overview') await this.loadOverview();
  }

  protected async loadOverview() {
    try {
      const [o, overdue] = await Promise.all([this.api.overview(), this.api.invoices({ filter: 'overdue', limit: '5' })]);
      this.overview.set(o);
      // Nothing overdue: show what falls due this week instead.
      const list = overdue.items.length ? overdue : await this.api.invoices({ filter: 'due_soon', limit: '5' });
      this.attentionTitle.set(overdue.items.length ? 'Overdue payments' : 'Due this week');
      this.attention.set(list.items);
    } catch (err) {
      this.toast.error(errorMessage(err));
    }
  }

  protected async loadPlans() {
    try {
      this.plans.set(await this.api.plans());
    } catch (err) {
      this.toast.error(errorMessage(err));
    }
  }

  protected async loadTenants(resetPage = false) {
    if (resetPage) this.tenantPage.set(1);
    const params: Record<string, string> = { limit: String(this.pageSize), offset: String((this.tenantPage() - 1) * this.pageSize) };
    if (this.search.trim()) params['search'] = this.search.trim();
    if (this.status) params['status'] = this.status;
    try {
      const res = await this.api.tenants(params);
      this.tenants.set(res.items);
      this.total.set(res.total);
    } catch (err) {
      this.toast.error(errorMessage(err));
    }
  }

  protected async goTenants(page: number) {
    this.tenantPage.set(page);
    await this.loadTenants();
  }

  protected async goAudit(page: number) {
    this.auditPage.set(page);
    await this.loadAudit();
  }

  protected async loadAudit() {
    try {
      const r = await this.api.audit(this.pageSize, (this.auditPage() - 1) * this.pageSize);
      this.audit.set(r.items);
      this.auditTotal.set(r.total);
    } catch (err) {
      this.toast.error(errorMessage(err));
    }
  }

  /** Something changed inside a sheet or tab: refresh the numbers behind it. */
  protected async refreshAll() {
    await Promise.all([this.loadOverview(), this.loadTenants(), this.loadPlans()]);
  }

  protected open(id: string) {
    this.creating.set(false);
    this.selectedId.set(id);
  }

  protected actionLabel(a: string) {
    return a.replace(/^platform\./, '').replace(/_/g, ' ');
  }

  protected async signOut() {
    await this.auth.logout();
    await this.router.navigate(['/login']);
  }
}
