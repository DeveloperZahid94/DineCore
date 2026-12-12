import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
  output,
  signal,
} from '@angular/core';
import type { DietaryTag, PublicMenuItem } from '@dinecore/contracts';
import { toMinor } from '@dinecore/domain';
import { IconComponent, MoneyPipe, SpotlightDirective, TiltDirective, type IconName } from '@dinecore/ui';

export const TAG_META: Record<DietaryTag, { label: string; icon: IconName; tone: string }> = {
  veg: { label: 'Vegetarian', icon: 'leaf', tone: 'veg' },
  vegan: { label: 'Vegan', icon: 'leaf', tone: 'veg' },
  spicy: { label: 'Spicy', icon: 'flame', tone: 'spicy' },
  gluten_free: { label: 'Gluten-free', icon: 'wheat', tone: 'neutral' },
  contains_nuts: { label: 'Contains nuts', icon: 'alert', tone: 'warn' },
  chef_pick: { label: "Chef's pick", icon: 'star', tone: 'brand' },
  new: { label: 'New', icon: 'sparkles', tone: 'info' },
};

@Component({
  selector: 'dc-item-card',
  imports: [MoneyPipe, TiltDirective, SpotlightDirective, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[class]': '"card card--" + variant()' },
  template: `
    <button
      type="button"
      class="surface"
      dcSpotlight
      dcTilt
      [dcTiltMax]="variant() === 'feature' ? 10 : 6"
      [disabled]="!item().available"
      (click)="selected.emit(item())"
      [attr.aria-label]="
        item().name + ', ' + (price() | money: currency() : locale())
      "
    >
      <div class="media">
        @if (item().imageUrl && !imgFailed()) {
          <img
            [src]="item().imageUrl"
            [alt]="''"
            loading="lazy"
            decoding="async"
            (error)="imgFailed.set(true)"
          />
        } @else {
          <div class="media-fallback" aria-hidden="true">
            {{ item().name.charAt(0) }}
          </div>
        }
        <span class="glare" aria-hidden="true"></span>
        @if (item().modelUrl) {
          <span class="badge-3d"><dc-icon name="box" [size]="12" [stroke]="2.2" /> 3D · AR</span>
        }
      </div>

      <div class="body">
        <div class="tags">
          @for (t of visibleTags(); track t) {
            <span class="tag" [attr.data-tone]="tagMeta[t].tone">
              <dc-icon [name]="tagMeta[t].icon" [size]="12" [stroke]="2.2" />
              {{ tagMeta[t].label }}
            </span>
          }
        </div>
        <h3 class="name">{{ item().name }}</h3>
        <p class="desc">{{ item().description }}</p>
        <div class="foot">
          <span class="price">
            @if (item().variants.length > 1) {
              <small>from</small>
            }
            {{ price() | money: currency() : locale() }}
          </span>
          @if (item().prepMinutes) {
            <span class="meta"><dc-icon name="clock" [size]="13" />
              {{ item().prepMinutes }} min</span
            >
          }
          <span class="add" aria-hidden="true"><dc-icon name="plus" [size]="18" [stroke]="2.4" /></span>
        </div>
      </div>
    </button>
  `,
  styleUrl: './item-card.component.scss',
})
export class ItemCardComponent {
  readonly item = input.required<PublicMenuItem>();
  readonly currency = input.required<string>();
  readonly locale = input('en');
  readonly variant = input<'feature' | 'grid'>('grid');
  readonly selected = output<PublicMenuItem>();

  protected readonly tagMeta = TAG_META;
  protected readonly imgFailed = signal(false);
  protected readonly visibleTags = computed(() => this.item().tags.slice(0, 2));
  protected readonly price = computed(() => {
    const prices = [
      this.item().basePrice,
      ...this.item().variants.map((v) => v.price),
    ].map(toMinor);
    return Math.min(...prices);
  });
}
