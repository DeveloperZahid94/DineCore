import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { IconComponent, RevealDirective, SheetComponent, SpotlightDirective } from '@dinecore/ui';
import { API_URL, AuthStore, BranchStore, ToastService, errorCode, errorMessage } from '@dinecore/web-core';
import { ConfirmComponent } from '../dashboard/shared/confirm.component';
import { PrintIsolationComponent } from './print-isolation.component';
import { TenantInfoService } from '../dashboard/shared/tenant-info.service';

interface Area { id: string; name: string; sortOrder: number; version: number }
interface TableRow {
  id: string; areaId: string; label: string; seats: number; isActive: boolean; version: number;
  qrToken: string | null; qrUrl: string | null;
  session: { id: string; status: string; guests: number } | null;
}
interface Floor { areas: Area[]; tables: TableRow[] }
interface QrCard { tableId: string; label: string; area: string; url: string; image: string }

type Confirm =
  | { kind: 'regenerate' | 'revoke'; table: TableRow }
  | { kind: 'archive-table'; table: TableRow }
  | { kind: 'archive-area'; area: Area };

@Component({
  selector: 'dc-tables-page',
  imports: [FormsModule, SheetComponent, ConfirmComponent, PrintIsolationComponent, IconComponent, SpotlightDirective, RevealDirective],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './tables.page.html',
  styleUrl: './tables.page.scss',
})
export class TablesPage {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  protected readonly auth = inject(AuthStore);
  protected readonly branches = inject(BranchStore);
  private readonly toast = inject(ToastService);
  protected readonly tenant = inject(TenantInfoService);

  protected readonly floor = signal<Floor | null>(null);
  protected readonly error = signal('');
  protected readonly saving = signal(false);

  protected readonly areaEdit = signal<Area | 'new' | null>(null);
  protected areaName = '';
  protected readonly tableEdit = signal<TableRow | { new: true; areaId: string } | null>(null);
  protected tableDraft = { areaId: '', label: '', seats: 4, isActive: true };
  protected readonly confirm = signal<Confirm | null>(null);

  protected readonly printing = signal(false);
  protected readonly cards = signal<QrCard[] | null>(null);

  protected readonly areas = computed(() => [...(this.floor()?.areas ?? [])].sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name)));
  protected readonly byArea = computed(() => {
    const m = new Map<string, TableRow[]>();
    for (const t of this.floor()?.tables ?? []) m.set(t.areaId, [...(m.get(t.areaId) ?? []), t]);
    return m;
  });
  protected readonly totalSeats = computed(() => (this.floor()?.tables ?? []).reduce((s, t) => s + t.seats, 0));

  constructor() {
    void this.tenant.load().catch(() => undefined);
    effect(() => {
      if (this.branches.currentId()) {
        this.floor.set(null);
        this.cards.set(null);
        void this.load();
      }
    });
  }

  async load() {
    try {
      this.floor.set(await firstValueFrom(this.http.get<Floor>(`${this.api}/api/v1/branches/${this.branches.currentId()}/floor`)));
      this.error.set('');
    } catch (err) {
      this.error.set(errorMessage(err));
    }
  }

  private fail(err: unknown) {
    if (errorCode(err) === 'version_conflict') {
      this.toast.error('This was changed by someone else — the floor plan has been reloaded.');
      void this.load();
    } else this.toast.error(errorMessage(err));
  }

  // ---------------------------------------------------------------- areas
  protected openArea(a: Area | 'new') {
    this.areaName = a === 'new' ? '' : a.name;
    this.areaEdit.set(a);
  }
  protected async saveArea() {
    const a = this.areaEdit();
    if (!a || !this.areaName.trim()) return;
    this.saving.set(true);
    try {
      if (a === 'new') {
        await firstValueFrom(this.http.post(`${this.api}/api/v1/branches/${this.branches.currentId()}/areas`, { name: this.areaName.trim(), sortOrder: this.areas().length }));
      } else {
        await firstValueFrom(this.http.put(`${this.api}/api/v1/areas/${a.id}`, { version: a.version, name: this.areaName.trim(), sortOrder: a.sortOrder }));
      }
      this.areaEdit.set(null);
      this.toast.success('Area saved');
      await this.load();
    } catch (err) {
      this.fail(err);
    } finally {
      this.saving.set(false);
    }
  }

  // ---------------------------------------------------------------- tables
  protected openTable(t: TableRow | 'new', areaId?: string) {
    if (t === 'new') {
      const existing = this.floor()?.tables ?? [];
      const nums = existing.map((x) => Number(x.label)).filter((n) => Number.isFinite(n));
      this.tableDraft = { areaId: areaId ?? this.areas()[0]?.id ?? '', label: String((nums.length ? Math.max(...nums) : 0) + 1), seats: 4, isActive: true };
      this.tableEdit.set({ new: true, areaId: this.tableDraft.areaId });
    } else {
      this.tableDraft = { areaId: t.areaId, label: t.label, seats: t.seats, isActive: t.isActive };
      this.tableEdit.set(t);
    }
  }
  protected isNewTable() {
    const t = this.tableEdit();
    return !!t && 'new' in t;
  }
  protected async saveTable() {
    const t = this.tableEdit();
    if (!t || !this.tableDraft.label.trim()) return;
    this.saving.set(true);
    const body = { areaId: this.tableDraft.areaId, label: this.tableDraft.label.trim(), seats: Number(this.tableDraft.seats) || 1 };
    try {
      if ('new' in t) {
        await firstValueFrom(this.http.post(`${this.api}/api/v1/branches/${this.branches.currentId()}/tables`, body));
        this.toast.success(`Table ${body.label} added with a fresh QR code`);
      } else {
        await firstValueFrom(this.http.put(`${this.api}/api/v1/tables/${t.id}`, { ...body, version: t.version, isActive: this.tableDraft.isActive }));
        this.toast.success(`Table ${body.label} saved`);
      }
      this.tableEdit.set(null);
      await this.load();
    } catch (err) {
      this.fail(err);
    } finally {
      this.saving.set(false);
    }
  }

  // ---------------------------------------------------------------- QR & archive
  protected async copy(url: string | null) {
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      this.toast.success('QR link copied');
    } catch {
      this.toast.error('Could not copy — select and copy the link manually.');
    }
  }

  protected confirmTitle(): string {
    const c = this.confirm();
    if (!c) return '';
    if (c.kind === 'archive-area') return `Remove area “${c.area.name}”?`;
    return { regenerate: `New QR code for table ${c.table.label}?`, revoke: `Disable the QR code of table ${c.table.label}?`, 'archive-table': `Remove table ${c.table.label}?` }[c.kind];
  }
  protected confirmMessage(): string {
    const c = this.confirm();
    if (!c) return '';
    return {
      regenerate: 'The printed QR card on this table will stop working. Print and place the new card.',
      revoke: 'Guests will not be able to start new orders from this table until you generate a new code.',
      'archive-table': 'Its QR code stops working. Past orders and bills are kept.',
      'archive-area': 'Only areas without tables can be removed.',
    }[c.kind];
  }

  protected async doConfirm() {
    const c = this.confirm();
    if (!c) return;
    this.saving.set(true);
    try {
      if (c.kind === 'regenerate') await firstValueFrom(this.http.post(`${this.api}/api/v1/tables/${c.table.id}/qr/regenerate`, {}));
      if (c.kind === 'revoke') await firstValueFrom(this.http.post(`${this.api}/api/v1/tables/${c.table.id}/qr/revoke`, {}));
      if (c.kind === 'archive-table') await firstValueFrom(this.http.post(`${this.api}/api/v1/tables/${c.table.id}/archive`, { version: c.table.version }));
      if (c.kind === 'archive-area') await firstValueFrom(this.http.post(`${this.api}/api/v1/areas/${c.area.id}/archive`, { version: c.area.version }));
      this.toast.success('Done');
      this.cards.set(null);
      await this.load();
    } catch (err) {
      this.fail(err);
    } finally {
      this.confirm.set(null);
      this.saving.set(false);
    }
  }

  // ---------------------------------------------------------------- print cards
  protected async openPrint() {
    this.printing.set(true);
    if (this.cards()) return;
    try {
      const res = await firstValueFrom(this.http.get<{ items: QrCard[] }>(`${this.api}/api/v1/branches/${this.branches.currentId()}/qr-sheet`));
      this.cards.set(res.items);
    } catch (err) {
      this.printing.set(false);
      this.toast.error(errorMessage(err));
    }
  }

  protected print() {
    window.print();
  }
}
