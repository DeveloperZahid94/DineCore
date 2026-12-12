import { IconComponent, RevealDirective, type IconName } from '@dinecore/ui';
import { HttpClient, HttpParams } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { DatePipe, JsonPipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { API_URL, BranchStore, errorMessage } from '@dinecore/web-core';

interface AuditEntry {
  id: string; action: string; entityType: string; entityId: string | null; actorType: string; actorName: string | null;
  branchId: string | null; data: Record<string, unknown>; ip: string | null; createdAt: string;
}

const LABELS: Record<string, string> = {
  'tenant.registered': 'Restaurant created', 'tenant.updated': 'Restaurant profile updated',
  'auth.login': 'Signed in', 'auth.login_failed': 'Failed sign-in attempt', 'auth.password_reset': 'Password reset',
  'auth.refresh_reuse_detected': 'Session reuse detected (possible token theft)',
  'branch.created': 'Branch created', 'branch.updated': 'Branch updated', 'branch.archived': 'Branch archived',
  'branch.settings_updated': 'Billing settings changed',
  'staff.invited': 'Staff invited', 'staff.reinvited': 'Invitation re-sent', 'staff.invite_accepted': 'Invitation accepted',
  'staff.updated': 'Staff updated', 'staff.removed': 'Staff removed',
  'area.created': 'Area created', 'area.updated': 'Area updated', 'area.archived': 'Area removed',
  'table.created': 'Table created', 'table.updated': 'Table updated', 'table.archived': 'Table removed',
  'table.qr_regenerated': 'QR code regenerated', 'table.qr_revoked': 'QR code disabled',
  'station.created': 'Station created', 'station.updated': 'Station updated', 'station.archived': 'Station removed',
  'menu.category_created': 'Category created', 'menu.category_updated': 'Category updated', 'menu.category_archived': 'Category removed',
  'menu.item_created': 'Dish created', 'menu.item_updated': 'Dish updated', 'menu.item_archived': 'Dish removed',
  'menu.item_availability': 'Availability changed',
  'session.opened': 'Table opened', 'session.confirmed': 'Table confirmed', 'session.closed': 'Table closed',
  'order.cancelled': 'Order cancelled', 'bill.generated': 'Bill generated', 'bill.voided': 'Bill voided',
  'payment.recorded': 'Payment recorded', 'payment.reversed': 'Payment reversed',
  'platform.tenant_status': 'Status changed by DineCore', 'platform.tenant_plan': 'Plan changed by DineCore',
};
const SENSITIVE = new Set(['auth.login_failed', 'auth.refresh_reuse_detected', 'payment.reversed', 'bill.voided', 'order.cancelled', 'staff.removed', 'platform.tenant_status']);

const ICON_BY_PREFIX: [string, IconName][] = [
  ['auth.', 'shield'], ['staff.', 'users'], ['menu.', 'soup'], ['order.', 'orders'], ['payment.', 'cash'],
  ['bill.', 'receipt'], ['table.', 'qr'], ['area.', 'pin'], ['station.', 'chef'], ['branch.', 'store'],
  ['tenant.', 'palette'], ['session.', 'chair'], ['platform.', 'shield'],
];

@Component({
  selector: 'dc-audit-page',
  imports: [FormsModule, DatePipe, JsonPipe, IconComponent, RevealDirective],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './audit.page.html',
  styleUrl: './audit.page.scss',
})
export class AuditPage {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly branches = inject(BranchStore);

  protected readonly entries = signal<AuditEntry[]>([]);
  protected readonly loading = signal(false);
  protected readonly done = signal(false);
  protected readonly error = signal('');
  protected readonly filter = signal('');
  protected readonly open = signal<string | null>(null);

  protected readonly visible = computed(() => {
    const q = this.filter().trim().toLowerCase();
    return this.entries().filter((e) => !q || e.action.includes(q) || this.label(e.action).toLowerCase().includes(q) || (e.actorName ?? '').toLowerCase().includes(q));
  });
  private readonly branchName = computed(() => new Map(this.branches.branches().map((b) => [b.id, b.name])));

  constructor() {
    void this.more();
  }

  protected label(action: string) {
    return LABELS[action] ?? action.replace(/[._]/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
  }
  protected sensitive(action: string) {
    return SENSITIVE.has(action);
  }
  protected actor(e: AuditEntry) {
    if (e.actorType === 'platform_admin') return 'DineCore support';
    if (e.actorType === 'system') return 'System';
    if (e.actorType === 'customer') return 'Guest';
    return e.actorName ?? 'Unknown';
  }
  protected where(e: AuditEntry) {
    return e.branchId ? this.branchName().get(e.branchId) ?? 'Other branch' : '';
  }
  protected hasData(e: AuditEntry) {
    return e.data && Object.keys(e.data).length > 0;
  }

  async more() {
    if (this.loading() || this.done()) return;
    this.loading.set(true);
    try {
      const last = this.entries().at(-1);
      const params = last ? new HttpParams().set('before', last.createdAt) : undefined;
      const res = await firstValueFrom(this.http.get<{ items: AuditEntry[] }>(`${this.api}/api/v1/audit`, { params }));
      this.entries.update((e) => [...e, ...res.items]);
      if (res.items.length < 100) this.done.set(true);
      this.error.set('');
    } catch (err) {
      this.error.set(errorMessage(err));
    } finally {
      this.loading.set(false);
    }
  }

  protected iconFor(action: string): IconName {
    return ICON_BY_PREFIX.find(([p]) => action.startsWith(p))?.[1] ?? 'activity';
  }
}
