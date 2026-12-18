import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { IconComponent, PagesComponent, RevealDirective, SheetComponent, SpotlightDirective, paged, type Paged } from '@dinecore/ui';
import { API_URL, AuthStore, BranchStore, ToastService, errorCode, errorMessage } from '@dinecore/web-core';
import { ConfirmComponent } from '../dashboard/shared/confirm.component';
import { PrintIsolationComponent } from './print-isolation.component';
import { TenantInfoService } from '../dashboard/shared/tenant-info.service';
import { FloorPlanComponent, autoPlace, type PlanShape, type PlanTable } from '../waiter/floor-plan.component';
import { ModulesStore } from '../../core/modules.store';

interface Area { id: string; name: string; sortOrder: number; version: number }
interface TableRow {
  id: string; areaId: string; label: string; seats: number; isActive: boolean; version: number;
  qrToken: string | null; qrUrl: string | null;
  posX: number | null; posY: number | null; shape: PlanShape; splitBillAllowed: boolean; gamesAllowed: boolean; onlinePayAllowed: boolean;
  session: { id: string; status: string; guests: number } | null;
}
interface Placement { x: number; y: number; shape: PlanShape }
interface Floor { areas: Area[]; tables: TableRow[] }
interface QrCard { tableId: string; label: string; area: string; url: string; image: string }

type Confirm =
  | { kind: 'regenerate' | 'revoke'; table: TableRow }
  | { kind: 'archive-table'; table: TableRow }
  | { kind: 'archive-area'; area: Area };

@Component({
  selector: 'dc-tables-page',
  imports: [FormsModule, SheetComponent, ConfirmComponent, PrintIsolationComponent, IconComponent, SpotlightDirective, RevealDirective, FloorPlanComponent, PagesComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './tables.page.html',
  styleUrl: './tables.page.scss',
})
export class TablesPage {
  protected readonly modules = inject(ModulesStore);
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
  protected tableDraft = { areaId: '', label: '', seats: 4, isActive: true, splitBill: false, games: false, onlinePay: false };
  protected readonly confirm = signal<Confirm | null>(null);

  // Floor layout editor: draft positions until saved.
  protected readonly arranging = signal(false);
  protected readonly placements = signal<ReadonlyMap<string, Placement>>(new Map());
  protected readonly placeSel = signal<string | null>(null);
  protected readonly shapes: { value: PlanShape; label: string }[] = [
    { value: 'square', label: 'Square' }, { value: 'round', label: 'Round' }, { value: 'rect', label: 'Long' },
  ];
  protected readonly planAreas = computed(() => {
    const draft = this.placements();
    return this.areas().map((a) => ({
      ...a,
      plan: (this.byArea().get(a.id) ?? []).map<PlanTable>((t) => {
        const d = draft.get(t.id);
        return {
          id: t.id, label: t.label, seats: t.seats, shape: d?.shape ?? t.shape ?? 'square',
          x: d?.x ?? t.posX, y: d?.y ?? t.posY, state: t.session ? 'occupied' : 'free', meta: `${t.seats} seats`, inactive: !t.isActive,
        };
      }),
    }));
  });
  protected readonly selectedPlacement = computed(() => {
    const id = this.placeSel();
    return id ? (this.floor()?.tables.find((t) => t.id === id) ?? null) : null;
  });

  protected readonly printing = signal(false);
  protected readonly cards = signal<QrCard[] | null>(null);

  protected readonly areas = computed(() => [...(this.floor()?.areas ?? [])].sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name)));
  protected readonly byArea = computed(() => {
    const m = new Map<string, TableRow[]>();
    for (const t of this.floor()?.tables ?? []) m.set(t.areaId, [...(m.get(t.areaId) ?? []), t]);
    return m;
  });
  private readonly areaPages = new Map<string, Paged<TableRow>>();
  protected areaPage(id: string) {
    let p = this.areaPages.get(id);
    if (!p) this.areaPages.set(id, (p = paged(() => this.byArea().get(id))));
    return p;
  }
  /** Tables where guests may play games while they wait. */
  protected readonly gamesOn = computed(() => (this.floor()?.tables ?? []).filter((t) => t.gamesAllowed).length);
  /** Tables where guests may pay online (scan to pay). */
  protected readonly onlineOn = computed(() => (this.floor()?.tables ?? []).filter((t) => t.onlinePayAllowed).length);
  protected readonly onlineBusy = signal(false);
  protected readonly gamesBusy = signal(false);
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
      this.tableDraft = { areaId: areaId ?? this.areas()[0]?.id ?? '', label: String((nums.length ? Math.max(...nums) : 0) + 1), seats: 4, isActive: true, splitBill: false, games: false, onlinePay: false };
      this.tableEdit.set({ new: true, areaId: this.tableDraft.areaId });
    } else {
      this.tableDraft = { areaId: t.areaId, label: t.label, seats: t.seats, isActive: t.isActive, splitBill: t.splitBillAllowed, games: t.gamesAllowed, onlinePay: t.onlinePayAllowed };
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
    const body = { areaId: this.tableDraft.areaId, label: this.tableDraft.label.trim(), seats: Number(this.tableDraft.seats) || 1, splitBill: this.tableDraft.splitBill, games: this.tableDraft.games, onlinePay: this.tableDraft.onlinePay };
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

  /** Guest games on or off for every table in this branch. */
  protected async setAllGames(allowed: boolean) {
    this.gamesBusy.set(true);
    try {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/branches/${this.branches.currentId()}/tables/games`, { allowed }));
      this.toast.success(allowed ? 'Games are on for every table' : 'Games are off for every table');
      await this.load();
    } catch (err) {
      this.fail(err);
    } finally {
      this.gamesBusy.set(false);
    }
  }

  /** Paying online on or off for every table in this branch. */
  protected async setAllOnline(allowed: boolean) {
    this.onlineBusy.set(true);
    try {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/branches/${this.branches.currentId()}/tables/online-pay`, { allowed }));
      this.toast.success(allowed ? 'Guests can pay online at every table' : 'Paying online is off at every table');
      await this.load();
    } catch (err) {
      this.fail(err);
    } finally {
      this.onlineBusy.set(false);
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

  // ---------------------------------------------------------------- floor layout
  protected startArranging() {
    this.placements.set(new Map());
    this.placeSel.set(null);
    this.arranging.set(true);
  }

  protected place(id: string, x: number, y: number) {
    const t = this.floor()?.tables.find((x) => x.id === id);
    if (!t) return;
    this.placements.update((m) => new Map(m).set(id, { x, y, shape: m.get(id)?.shape ?? t.shape ?? 'square' }));
  }

  protected shapeOf(id: string): PlanShape {
    const t = this.floor()?.tables.find((x) => x.id === id);
    return this.placements().get(id)?.shape ?? t?.shape ?? 'square';
  }

  protected setShape(id: string, shape: PlanShape) {
    const pos = this.planAreas().flatMap((a) => [...autoPlace(a.plan).entries()]).find(([k]) => k === id)?.[1];
    if (!pos) return;
    this.placements.update((m) => new Map(m).set(id, { x: m.get(id)?.x ?? pos.x, y: m.get(id)?.y ?? pos.y, shape }));
  }

  /** Saves every table's spot (tables never moved keep the tidy grid they are shown in). */
  protected async saveLayout() {
    const version = new Map((this.floor()?.tables ?? []).map((t) => [t.id, t.version]));
    const items = this.planAreas().flatMap((a) => {
      const pos = autoPlace(a.plan);
      return a.plan.flatMap((p) => {
        const at = pos.get(p.id);
        const v = version.get(p.id);
        return at && v != null ? [{ id: p.id, version: v, x: Math.round(at.x * 100) / 100, y: Math.round(at.y * 100) / 100, shape: p.shape }] : [];
      });
    });
    if (!items.length) return;
    this.saving.set(true);
    try {
      await firstValueFrom(this.http.put(`${this.api}/api/v1/branches/${this.branches.currentId()}/floor-layout`, { items }));
      this.toast.success('Floor plan saved — the Floor screen shows it now');
      this.arranging.set(false);
      await this.load();
    } catch (err) {
      this.fail(err);
    } finally {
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
