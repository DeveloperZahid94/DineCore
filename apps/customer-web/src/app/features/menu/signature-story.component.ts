import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import type { PublicMenuItem } from '@dinecore/contracts';
import { toMinor } from '@dinecore/domain';
import { IconComponent, MoneyPipe } from '@dinecore/ui';

/**
 * Cinematic, scroll-driven opening for the guest menu.
 *
 * The restaurant's signature dish fills the screen; as the guest scrolls, the
 * photo splits into layers ("exploded" view) while poster headlines change,
 * then it re-assembles into the dish name, price and an Add button.
 *
 * Pure CSS scroll-driven animations (animation-timeline: view()), so it costs
 * no JavaScript per frame. Browsers without support, and anyone who prefers
 * reduced motion, get the final frame as a still poster.
 */
@Component({
  selector: 'dc-signature-story',
  imports: [IconComponent, MoneyPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="story" aria-labelledby="sig-name">
      <div class="stage">
        <div class="bg" aria-hidden="true"><span class="glow a"></span><span class="glow b"></span></div>

        <p class="eyebrow"><span class="dot" aria-hidden="true"></span>{{ greeting() }}@if (tagline()) { · {{ tagline() }} }</p>

        <div class="dish" aria-hidden="true">
          @for (i of slices; track i) {
            <div class="slice" [style.--i]="i" [style.--o]="i - 2">
              <img [src]="item().imageUrl" alt="" decoding="async" fetchpriority="high" />
            </div>
          }
        </div>

        <p class="line l1" aria-hidden="true"><span>Made</span><span class="outline">to order</span></p>
        <p class="line l2" aria-hidden="true"><span>Every</span><span class="accent">layer</span><span class="outline">counts</span></p>

        <div class="final">
          <p class="kicker"><dc-icon name="star" [size]="14" />Signature at {{ restaurant() }}</p>
          <h2 id="sig-name">{{ item().name }}</h2>
          <div class="buy">
            <strong>{{ price() | money: currency() : locale() }}</strong>
            <button type="button" class="add" (click)="choose.emit(item())">
              <dc-icon name="plus" [size]="18" />Order this
            </button>
          </div>
        </div>

        <button type="button" class="skip" (click)="skip.emit()">Skip to menu<dc-icon name="chevronDown" [size]="16" /></button>
        <span class="progress" aria-hidden="true"><span></span></span>
      </div>
    </section>
  `,
  styleUrl: './signature-story.component.scss',
})
export class SignatureStoryComponent {
  readonly item = input.required<PublicMenuItem>();
  readonly restaurant = input.required<string>();
  readonly tagline = input<string | null>(null);
  readonly greeting = input('Welcome');
  readonly currency = input.required<string>();
  readonly locale = input('en');
  readonly choose = output<PublicMenuItem>();
  readonly skip = output<void>();

  protected readonly slices = [0, 1, 2, 3, 4];
  protected readonly price = computed(() => toMinor(this.item().basePrice));
}
