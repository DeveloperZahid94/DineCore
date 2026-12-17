import { IconComponent, PagerComponent, RevealDirective, type IconName, PAGE_SIZE } from '@dinecore/ui';
import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { DatePipe, JsonPipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { API_URL, BranchStore, errorMessage } from '@dinecore/web-core';
import { debounce } from '../orders/ops-shared';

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
  imports: [FormsModule, DatePipe, JsonPipe, IconComponent, RevealDirective, PagerComponent],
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
  protected readonly error = signal('');
  protected readonly filter = signal('');
  protected readonly from = signal('');
  protected readonly to = signal('');
  protected readonly open = signal<string | null>(null);
  protected readonly total = signal(0);
  protected readonly page = signal(1);
  protected readonly pageSize = signal(PAGE_SIZE);
  /** The server searches every entry; this is the current page. */
  protected readonly visible = computed(() => this.entries());
  private seq = 0;
  private readonly branchName = computed(() => new Map(this.branches.branches().map((b) => [b.id, b.name])));

  constructor() {
    const later = debounce(() => this.reload(), 300);
    let first = true;
    effect(() => {
      this.filter();
      this.from();
      this.to();
      if (first) {
        first = false;
        untracked(() => this.reload());
        return;
      }
      untracked(later);
    });
  }

  protected reload() {
    this.page.set(1);
    void this.more();
  }

  protected goPage(p: number) {
    this.page.set(p);
    void this.more();
  }

  protected setPageSize(n: number) {
    this.pageSize.set(n);
    this.reload();
  }

  protected clearDates() {
    this.from.set('');
    this.to.set('');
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

  /** Loads the current page (search, dates and paging all run on the server). */
  async more() {
    const seq = ++this.seq;
    this.loading.set(true);
    try {
      const q = this.filter().trim();
      const params: Record<string, string> = { limit: String(this.pageSize()), offset: String((this.page() - 1) * this.pageSize()) };
      if (q) {
        params['q'] = q;
        // On-screen names ("Table opened") are not stored; send the matching action codes too.
        const ql = q.toLowerCase();
        const codes = Object.entries(LABELS).filter(([, l]) => l.toLowerCase().includes(ql)).map(([c]) => c);
        if (codes.length) params['actions'] = codes.slice(0, 50).join(',');
      }
      // Dates are the user's local days.
      if (this.from()) params['from'] = new Date(`${this.from()}T00:00:00`).toISOString();
      if (this.to()) params['to'] = new Date(new Date(`${this.to()}T00:00:00`).getTime() + 86_400_000).toISOString();
      const res = await firstValueFrom(this.http.get<{ items: AuditEntry[]; total: number }>(`${this.api}/api/v1/audit/page`, { params }));
      if (seq !== this.seq) return;
      this.entries.set(res.items);
      this.total.set(res.total);
      this.open.set(null);
      this.error.set('');
    } catch (err) {
      if (seq === this.seq) this.error.set(errorMessage(err));
    } finally {
      if (seq === this.seq) this.loading.set(false);
    }
  }

  protected iconFor(action: string): IconName {
    return ICON_BY_PREFIX.find(([p]) => action.startsWith(p))?.[1] ?? 'activity';
  }
}
