import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { ALLERGEN_LABELS, type PublicMenu, type PublicMenuItem } from '@dinecore/contracts';
import { toMinor } from '@dinecore/domain';
import { IconComponent, ModelViewerComponent, MoneyPipe, SheetComponent } from '@dinecore/ui';
import { CartStore, unitPriceMinor } from '../../state/cart.store';
import { ConciergeService } from './concierge.service';
import { TAG_META } from './item-card.component';
import { DIET_LABEL, DIET_TAGS, dietOf } from './diet';
import { DietMarkComponent } from './diet-mark.component';

@Component({
  selector: 'dc-item-sheet',
  imports: [SheetComponent, ModelViewerComponent, MoneyPipe, IconComponent, DietMarkComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './item-sheet.component.html',
  styleUrl: './item-sheet.component.scss',
})
export class ItemSheetComponent {
  readonly item = input<PublicMenuItem | null>(null);
  readonly menu = input.required<PublicMenu>();
  readonly closed = output<void>();
  readonly openItem = output<PublicMenuItem>();

  private readonly cart = inject(CartStore);
  private readonly concierge = inject(ConciergeService);
  protected readonly tagMeta = TAG_META;
  protected readonly dietLabel = DIET_LABEL;
  protected readonly diet = computed(() => {
    const it = this.item();
    return it ? dietOf(it) : null;
  });
  /** The diet is shown as the mark line under the title, so the chips show the other tags. */
  protected readonly chipTags = computed(() => (this.item()?.tags ?? []).filter((t) => !DIET_TAGS.includes(t)));
  protected readonly allergenNames = computed(() => (this.item()?.allergens ?? []).map((a) => ALLERGEN_LABELS[a]));
  protected isPopularOption(optionId: string) {
    return this.item()?.popularAddOnIds.includes(optionId) ?? false;
  }

  protected readonly view = signal<'photo' | '3d'>('photo');
  protected readonly variantId = signal<string | null>(null);
  protected readonly addOnIds = signal<string[]>([]);
  protected readonly note = signal('');
  protected readonly quantity = signal(1);
  protected readonly justAdded = signal(false);

  protected readonly currency = computed(() => this.menu().restaurant.currency);
  protected readonly locale = computed(() => this.menu().restaurant.locale);

  protected readonly unitMinor = computed(() => {
    const item = this.item();
    return item ? unitPriceMinor(item, this.variantId(), this.addOnIds()) : 0;
  });
  protected readonly totalMinor = computed(
    () => this.unitMinor() * this.quantity(),
  );

  /** Groups whose minimum selection is not met yet (e.g. "How would you like it?"). */
  protected readonly missingGroups = computed(() =>
    (this.item()?.addOnGroups ?? []).filter(
      (g) =>
        g.options.filter((o) => this.addOnIds().includes(o.id)).length <
        g.minSelect,
    ),
  );

  protected readonly pairing = computed(() => {
    const item = this.item();
    return item ? this.concierge.pairingFor(item, this.menu()) : undefined;
  });

  constructor() {
    // Reset the configuration whenever a different item is opened.
    effect(() => {
      const item = this.item();
      this.view.set('photo');
      this.variantId.set(item?.variants[0]?.id ?? null);
      this.addOnIds.set([]);
      this.note.set('');
      this.quantity.set(1);
      this.justAdded.set(false);
    });
  }

  protected toggleOption(groupId: string, optionId: string) {
    const group = this.item()?.addOnGroups.find((g) => g.id === groupId);
    if (!group) return;
    const groupOptionIds = group.options.map((o) => o.id);
    this.addOnIds.update((ids) => {
      if (ids.includes(optionId)) return ids.filter((id) => id !== optionId);
      if (group.maxSelect === 1)
        return [...ids.filter((id) => !groupOptionIds.includes(id)), optionId];
      const selectedInGroup = ids.filter((id) =>
        groupOptionIds.includes(id),
      ).length;
      return selectedInGroup >= group.maxSelect ? ids : [...ids, optionId];
    });
  }

  protected readonly minor = toMinor;

  protected isSelected(optionId: string) {
    return this.addOnIds().includes(optionId);
  }

  protected step(delta: number) {
    this.quantity.update((q) => Math.min(20, Math.max(1, q + delta)));
  }

  protected onNote(event: Event) {
    this.note.set((event.target as HTMLTextAreaElement).value);
  }

  protected addToCart() {
    const item = this.item();
    if (!item || this.missingGroups().length) return;
    this.cart.add(item, {
      variantId: this.variantId(),
      addOnIds: this.addOnIds(),
      note: this.note(),
      quantity: this.quantity(),
    });
    this.justAdded.set(true);
    setTimeout(() => this.closed.emit(), 550);
  }
}
