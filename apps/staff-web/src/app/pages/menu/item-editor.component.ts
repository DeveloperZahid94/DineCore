import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, effect, inject, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { ALLERGENS, ALLERGEN_LABELS, DIETARY_TAGS, menuItemSchema } from '@dinecore/contracts';
import { IconComponent, ModelViewerComponent, SheetComponent } from '@dinecore/ui';
import { API_URL, ToastService, errorCode, errorMessage, fieldErrors, mediaUrl } from '@dinecore/web-core';
import { DIET_TAGS, TAG_LABELS, type AdminCategory, type AdminGroup, type AdminItem, type AdminVariant, type Station } from './menu.types';

interface Draft {
  categoryId: string;
  stationId: string | null;
  name: string;
  description: string;
  imageUrl: string | null;
  modelUrl: string | null;
  basePrice: string;
  tags: string[];
  allergens: string[];
  prepMinutes: number | null;
  calories: number | null;
  isAvailable: boolean;
  sortOrder: number;
  variants: AdminVariant[];
  addOnGroups: AdminGroup[];
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

@Component({
  selector: 'dc-item-editor',
  imports: [FormsModule, SheetComponent, ModelViewerComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './item-editor.component.html',
  styleUrl: './item-editor.component.scss',
})
export class ItemEditorComponent {
  /** null = closed; 'new' = create; otherwise the item to edit. */
  readonly item = input<AdminItem | 'new' | null>(null);
  readonly categories = input.required<AdminCategory[]>();
  readonly stations = input.required<Station[]>();
  readonly defaultCategoryId = input<string | null>(null);
  readonly closed = output<void>();
  readonly saved = output<void>();

  private readonly http = inject(HttpClient);
  protected readonly api = inject(API_URL);
  private readonly toast = inject(ToastService);

  protected readonly dietTags = DIET_TAGS;
  protected readonly otherTags = DIETARY_TAGS.filter((t) => !(DIET_TAGS as readonly string[]).includes(t));
  protected readonly allergens = ALLERGENS;
  protected readonly allergenLabels = ALLERGEN_LABELS;
  /** Bumped on every diet change so the template re-reads the (mutable) draft. */
  private readonly dietVersion = signal(0);
  protected readonly diet = computed(() => {
    this.dietVersion();
    return DIET_TAGS.find((t) => this.draft?.tags.includes(t)) ?? null;
  });
  protected readonly tagLabels = TAG_LABELS;
  protected readonly mediaUrl = mediaUrl;

  protected draft: Draft = this.blank();
  protected readonly errors = signal<Record<string, string>>({});
  protected readonly saving = signal(false);
  protected readonly uploading = signal<'image' | 'model' | null>(null);
  protected readonly writing = signal(false);
  protected readonly dragOver = signal(false);
  protected readonly isNew = computed(() => this.item() === 'new');
  protected readonly preview = signal<'photo' | '3d'>('photo');
  protected readonly rev = signal(0); // bump to refresh derived bits of the mutable draft

  constructor() {
    effect(() => {
      const it = this.item();
      if (!it) return;
      this.errors.set({});
      this.preview.set('photo');
      if (it === 'new') {
        this.draft = this.blank();
      } else {
        this.draft = {
          categoryId: it.categoryId, stationId: it.stationId, name: it.name, description: it.description,
          imageUrl: it.imageUrl, modelUrl: it.modelUrl, basePrice: it.basePrice, tags: [...it.tags], allergens: [...(it.allergens ?? [])],
          prepMinutes: it.prepMinutes, calories: it.calories, isAvailable: it.isAvailable, sortOrder: it.sortOrder,
          variants: clone(it.variants), addOnGroups: clone(it.addOnGroups),
        };
      }
      this.rev.update((n) => n + 1);
    });
  }

  private blank(): Draft {
    return {
      categoryId: this.defaultCategoryId?.() ?? '', stationId: null, name: '', description: '', imageUrl: null, modelUrl: null,
      basePrice: '', tags: [], allergens: [], prepMinutes: null, calories: null, isAvailable: true, sortOrder: 0, variants: [], addOnGroups: [],
    };
  }

  /** Human-readable list of every validation problem (so nothing is hidden). */
  protected readonly summary = computed(() =>
    Object.entries(this.errors()).map(([path, msg]) => `${this.describe(path)}: ${msg}`),
  );

  private describe(path: string): string {
    const parts = path.split('.');
    const names: Record<string, string> = {
      name: 'Name', categoryId: 'Category', basePrice: 'Base price', imageUrl: 'Photo URL', modelUrl: '3D model URL',
      prepMinutes: 'Prep time', calories: 'Calories', description: 'Description', tags: 'Tags',
    };
    if (parts[0] === 'variants') return `Variant ${Number(parts[1]) + 1} ${parts[2] ?? ''}`.trim();
    if (parts[0] === 'addOnGroups') {
      const g = `Add-on group ${Number(parts[1]) + 1}`;
      return parts[2] === 'options' ? `${g}, option ${Number(parts[3]) + 1} ${parts[4] ?? ''}`.trim() : `${g} ${parts[2] ?? ''}`.trim();
    }
    return names[parts[0]] ?? path;
  }

  protected err(path: string) {
    return this.errors()[path];
  }

  protected setDiet(diet: string | null) {
    this.draft.tags = this.draft.tags.filter((t) => !(DIET_TAGS as readonly string[]).includes(t));
    if (diet) this.draft.tags.push(diet);
    this.dietVersion.update((v) => v + 1);
  }

  protected toggleAllergen(a: string) {
    const i = this.draft.allergens.indexOf(a);
    if (i >= 0) this.draft.allergens.splice(i, 1);
    else this.draft.allergens.push(a);
  }

  protected toggleTag(tag: string) {
    const i = this.draft.tags.indexOf(tag);
    if (i >= 0) this.draft.tags.splice(i, 1);
    else this.draft.tags.push(tag);
  }

  // ---------------------------------------------------------------- variants & add-ons
  protected addVariant() {
    this.draft.variants.push({ name: '', price: this.draft.basePrice || '', sortOrder: this.draft.variants.length });
  }
  protected removeVariant(i: number) {
    this.draft.variants.splice(i, 1);
  }
  protected addGroup() {
    this.draft.addOnGroups.push({ name: '', minSelect: 0, maxSelect: 1, sortOrder: this.draft.addOnGroups.length, options: [] });
    this.addOption(this.draft.addOnGroups.length - 1);
  }
  protected removeGroup(i: number) {
    this.draft.addOnGroups.splice(i, 1);
  }
  protected addOption(g: number) {
    const group = this.draft.addOnGroups[g];
    group.options.push({ name: '', price: '0', isAvailable: true, sortOrder: group.options.length });
  }
  protected removeOption(g: number, o: number) {
    this.draft.addOnGroups[g].options.splice(o, 1);
  }

  // ---------------------------------------------------------------- media
  protected onDrop(event: DragEvent) {
    event.preventDefault();
    this.dragOver.set(false);
    const file = event.dataTransfer?.files?.[0];
    if (file) void this.upload(file, file.name.toLowerCase().endsWith('.glb') ? 'model' : 'image');
  }
  protected onPick(event: Event, kind: 'image' | 'model') {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (file) void this.upload(file, kind);
  }

  private async upload(file: File, kind: 'image' | 'model') {
    if (file.size > (kind === 'image' ? 8 : 15) * 1024 * 1024) {
      this.toast.error(kind === 'image' ? 'Images must be under 8 MB.' : '3D models must be under 15 MB.');
      return;
    }
    this.uploading.set(kind);
    try {
      const fd = new FormData();
      fd.append('file', file, file.name);
      const res = await firstValueFrom(this.http.post<{ url: string; kind: 'image' | 'model' }>(`${this.api}/api/v1/media`, fd));
      if (res.kind === 'model') {
        this.draft.modelUrl = res.url;
        this.preview.set('3d');
      } else {
        this.draft.imageUrl = res.url;
        this.preview.set('photo');
      }
      this.rev.update((n) => n + 1);
      this.toast.success(res.kind === 'model' ? '3D model uploaded' : 'Photo uploaded');
    } catch (err) {
      this.toast.error(errorMessage(err));
    } finally {
      this.uploading.set(null);
    }
  }

  // ---------------------------------------------------------------- AI copy
  protected async writeWithAi() {
    if (!this.draft.name.trim()) {
      this.errors.set({ ...this.errors(), name: 'Enter the dish name first' });
      return;
    }
    this.writing.set(true);
    try {
      const category = this.categories().find((c) => c.id === this.draft.categoryId)?.name;
      const res = await firstValueFrom(
        this.http.post<{ description: string; tags: string[] }>(`${this.api}/api/v1/menu/ai/describe`, {
          name: this.draft.name.trim(),
          ...(category ? { category } : {}),
          ...(this.draft.description.trim() ? { notes: this.draft.description.trim().slice(0, 400) } : {}),
        }),
      );
      this.draft.description = res.description;
      for (const t of res.tags) if (!this.draft.tags.includes(t)) this.draft.tags.push(t);
      this.rev.update((n) => n + 1);
      this.toast.success('Description written — review it before saving.');
    } catch (err) {
      const code = errorCode(err);
      this.toast.error(code === 'ai_disabled' ? 'AI writing is not configured on this server yet.' : errorMessage(err));
    } finally {
      this.writing.set(false);
    }
  }

  // ---------------------------------------------------------------- save
  private payload() {
    const d = this.draft;
    const num = (v: number | string | null) => (v === null || v === '' || v === undefined ? null : Number(v));
    return {
      categoryId: d.categoryId,
      stationId: d.stationId || null,
      name: d.name,
      description: d.description,
      imageUrl: d.imageUrl?.trim() || null,
      modelUrl: d.modelUrl?.trim() || null,
      basePrice: String(d.basePrice ?? '').trim(),
      tags: d.tags,
      allergens: d.allergens,
      prepMinutes: num(d.prepMinutes),
      calories: num(d.calories),
      isAvailable: d.isAvailable,
      sortOrder: Number(d.sortOrder) || 0,
      variants: d.variants.map((v, i) => ({ ...(v.id ? { id: v.id } : {}), name: v.name, price: String(v.price ?? '').trim(), sortOrder: i })),
      addOnGroups: d.addOnGroups.map((g, gi) => ({
        ...(g.id ? { id: g.id } : {}),
        name: g.name, minSelect: Number(g.minSelect) || 0, maxSelect: Number(g.maxSelect) || 1, sortOrder: gi,
        options: g.options.map((o, oi) => ({
          ...(o.id ? { id: o.id } : {}), name: o.name, price: String(o.price ?? '0').trim() || '0', isAvailable: o.isAvailable, sortOrder: oi,
        })),
      })),
    };
  }

  protected async save() {
    const body = this.payload();
    const parsed = menuItemSchema.safeParse(body);
    const errs: Record<string, string> = {};
    if (!parsed.success) for (const i of parsed.error.issues) errs[i.path.join('.')] ??= i.message;
    body.addOnGroups.forEach((g, i) => {
      if (g.minSelect > g.maxSelect) errs[`addOnGroups.${i}.minSelect`] = 'Minimum cannot exceed maximum';
      if (g.maxSelect > g.options.length && g.options.length) errs[`addOnGroups.${i}.maxSelect`] = 'More than the number of options';
    });
    if (Object.keys(errs).length) {
      this.errors.set(errs);
      this.toast.error('Please fix the highlighted fields.');
      return;
    }
    this.errors.set({});
    this.saving.set(true);
    try {
      const it = this.item();
      if (it && it !== 'new') {
        await firstValueFrom(this.http.put(`${this.api}/api/v1/menu/items/${it.id}`, { ...parsed.data, version: it.version }));
      } else {
        await firstValueFrom(this.http.post(`${this.api}/api/v1/menu/items`, parsed.data));
      }
      this.toast.success(`${body.name} saved`);
      this.saved.emit();
    } catch (err) {
      if (errorCode(err) === 'version_conflict') {
        this.toast.error('This dish was changed by someone else. The menu was reloaded — please re-apply your edits.');
        this.saved.emit();
        return;
      }
      this.errors.set(fieldErrors(err));
      this.toast.error(errorMessage(err));
    } finally {
      this.saving.set(false);
    }
  }
}
