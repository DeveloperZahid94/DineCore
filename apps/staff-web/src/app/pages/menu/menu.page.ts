import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { IconComponent, PagesComponent, RevealDirective, SheetComponent, SpotlightDirective, TiltDirective, paged } from '@dinecore/ui';
import { API_URL, AuthStore, BranchStore, ToastService, errorCode, errorMessage, mediaUrl } from '@dinecore/web-core';
import { ConfirmComponent } from '../dashboard/shared/confirm.component';
import { TenantInfoService } from '../dashboard/shared/tenant-info.service';
import { money } from '../dashboard/shared/format';
import { ItemEditorComponent } from './item-editor.component';
import { TAG_LABELS, type AdminCategory, type AdminItem, type AdminMenu, type Station } from './menu.types';

type Tab = 'dishes' | 'categories' | 'stations';

@Component({
  selector: 'dc-menu-page',
  imports: [FormsModule, SheetComponent, TiltDirective, ConfirmComponent, ItemEditorComponent, IconComponent, SpotlightDirective, RevealDirective, PagesComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './menu.page.html',
  styleUrl: './menu.page.scss',
})
export class MenuPage {
  private readonly http = inject(HttpClient);
  protected readonly api = inject(API_URL);
  protected readonly auth = inject(AuthStore);
  protected readonly branches = inject(BranchStore);
  private readonly toast = inject(ToastService);
  private readonly tenantInfo = inject(TenantInfoService);
  protected readonly mediaUrl = mediaUrl;
  protected readonly tagLabels = TAG_LABELS;

  protected readonly menu = signal<AdminMenu | null>(null);
  protected readonly error = signal('');
  protected readonly tab = signal<Tab>('dishes');
  protected readonly search = signal('');
  protected readonly categoryFilter = signal<string | null>(null);
  protected readonly editing = signal<AdminItem | 'new' | null>(null);
  protected readonly busyId = signal<string | null>(null);

  protected readonly canManage = computed(() => this.auth.can('menu.manage'));
  protected readonly canSoldOut = computed(() => this.auth.canAny('menu.manage', 'kitchen.manage'));

  // category editor
  protected readonly catEdit = signal<AdminCategory | 'new' | null>(null);
  protected catDraft = { name: '', icon: '', isActive: true };
  // station editor
  protected readonly stEdit = signal<Station | 'new' | null>(null);
  protected stDraft = { name: '', color: '#ff8a3d' };
  protected readonly saving = signal(false);
  // archive confirmation
  protected readonly confirm = signal<{ kind: 'item' | 'category' | 'station'; id: string; version: number; name: string } | null>(null);

  protected readonly categories = computed(() => [...(this.menu()?.categories ?? [])].sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name)));
  protected readonly stations = computed(() => this.menu()?.stations ?? []);
  protected readonly counts = computed(() => {
    const m = new Map<string, number>();
    for (const i of this.menu()?.items ?? []) m.set(i.categoryId, (m.get(i.categoryId) ?? 0) + 1);
    return m;
  });
  protected readonly items = computed(() => {
    const q = this.search().trim().toLowerCase();
    const cat = this.categoryFilter();
    const order = new Map(this.categories().map((c, i) => [c.id, i]));
    return (this.menu()?.items ?? [])
      .filter((i) => (!cat || i.categoryId === cat) && (!q || i.name.toLowerCase().includes(q) || i.description.toLowerCase().includes(q)))
      .sort((a, b) => (order.get(a.categoryId) ?? 0) - (order.get(b.categoryId) ?? 0) || a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
  });
  protected readonly dishes = paged(() => this.items(), () => `${this.categoryFilter()} ${this.search()}`);
  protected readonly stationCounts = computed(() => {
    const m = new Map<string, number>();
    for (const i of this.menu()?.items ?? []) if (i.stationId) m.set(i.stationId, (m.get(i.stationId) ?? 0) + 1);
    return m;
  });
  protected readonly stationName = computed(() => new Map(this.stations().map((s) => [s.id, s])));

  constructor() {
    void this.tenantInfo.load().catch(() => undefined);
    void this.load();
  }

  protected price(item: AdminItem) {
    const prices = item.variants.length ? item.variants.map((v) => v.price) : [item.basePrice];
    const min = prices.reduce((a, b) => (Number(b) < Number(a) ? b : a));
    return (item.variants.length > 1 ? 'from ' : '') + money(min, this.tenantInfo.currency(), this.tenantInfo.locale());
  }

  protected soldOutHere(item: AdminItem) {
    const b = this.branches.currentId();
    return !!b && item.soldOutBranchIds.includes(b);
  }

  async load() {
    try {
      this.menu.set(await firstValueFrom(this.http.get<AdminMenu>(`${this.api}/api/v1/menu`)));
      this.error.set('');
    } catch (err) {
      this.error.set(errorMessage(err));
    }
  }

  private handleError(err: unknown) {
    if (errorCode(err) === 'version_conflict') {
      this.toast.error('This was changed by someone else — the menu has been reloaded.');
      void this.load();
    } else {
      this.toast.error(errorMessage(err));
    }
  }

  // ---------------------------------------------------------------- availability
  protected async setAvailability(item: AdminItem, branchId: string | null, available: boolean) {
    this.busyId.set(item.id);
    try {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/menu/items/${item.id}/availability`, { branchId, available }));
      this.toast.success(available ? `${item.name} is back on` : `${item.name} marked sold out${branchId ? ' at this branch' : ''}`);
      await this.load();
    } catch (err) {
      this.handleError(err);
    } finally {
      this.busyId.set(null);
    }
  }

  protected onSaved() {
    this.editing.set(null);
    void this.load();
  }

  // ---------------------------------------------------------------- categories
  protected openCategory(c: AdminCategory | 'new') {
    this.catDraft = c === 'new' ? { name: '', icon: '', isActive: true } : { name: c.name, icon: c.icon ?? '', isActive: c.isActive };
    this.catEdit.set(c);
  }

  protected async saveCategory() {
    const c = this.catEdit();
    if (!c || !this.catDraft.name.trim()) return;
    this.saving.set(true);
    try {
      if (c === 'new') {
        const sortOrder = Math.max(-1, ...this.categories().map((x) => x.sortOrder)) + 1;
        await firstValueFrom(this.http.post(`${this.api}/api/v1/menu/categories`, { name: this.catDraft.name.trim(), icon: this.catDraft.icon || null, sortOrder }));
      } else {
        await firstValueFrom(this.http.put(`${this.api}/api/v1/menu/categories/${c.id}`, {
          version: c.version, name: this.catDraft.name.trim(), icon: this.catDraft.icon || null, sortOrder: c.sortOrder, isActive: this.catDraft.isActive,
        }));
      }
      this.catEdit.set(null);
      this.toast.success('Category saved');
      await this.load();
    } catch (err) {
      this.handleError(err);
    } finally {
      this.saving.set(false);
    }
  }

  /** Swap sort order with the neighbour (two optimistic-locked updates). */
  protected async move(c: AdminCategory, dir: -1 | 1) {
    const list = this.categories();
    const i = list.findIndex((x) => x.id === c.id);
    const other = list[i + dir];
    if (!other) return;
    // Normalise to positions so ties cannot stall reordering.
    const a = { ...c, sortOrder: i + dir };
    const b = { ...other, sortOrder: i };
    try {
      for (const x of [a, b]) {
        await firstValueFrom(this.http.put(`${this.api}/api/v1/menu/categories/${x.id}`, {
          version: x.version, name: x.name, icon: x.icon, sortOrder: x.sortOrder, isActive: x.isActive,
        }));
      }
    } catch (err) {
      this.handleError(err);
    }
    await this.load();
  }

  // ---------------------------------------------------------------- stations
  protected openStation(s: Station | 'new') {
    this.stDraft = s === 'new' ? { name: '', color: '#ff8a3d' } : { name: s.name, color: s.color };
    this.stEdit.set(s);
  }

  protected async saveStation() {
    const s = this.stEdit();
    if (!s || !this.stDraft.name.trim()) return;
    this.saving.set(true);
    try {
      if (s === 'new') {
        await firstValueFrom(this.http.post(`${this.api}/api/v1/stations`, { name: this.stDraft.name.trim(), color: this.stDraft.color, sortOrder: this.stations().length }));
      } else {
        await firstValueFrom(this.http.put(`${this.api}/api/v1/stations/${s.id}`, { version: s.version, name: this.stDraft.name.trim(), color: this.stDraft.color, sortOrder: s.sortOrder }));
      }
      this.stEdit.set(null);
      this.toast.success('Station saved');
      await this.load();
    } catch (err) {
      this.handleError(err);
    } finally {
      this.saving.set(false);
    }
  }

  // ---------------------------------------------------------------- archive
  protected async doArchive() {
    const c = this.confirm();
    if (!c) return;
    this.saving.set(true);
    const path = c.kind === 'item' ? `menu/items/${c.id}` : c.kind === 'category' ? `menu/categories/${c.id}` : `stations/${c.id}`;
    try {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/${path}/archive`, { version: c.version }));
      this.toast.success(`${c.name} removed`);
      this.confirm.set(null);
      this.editing.set(null);
      await this.load();
    } catch (err) {
      this.confirm.set(null);
      this.handleError(err);
    } finally {
      this.saving.set(false);
    }
  }
}
