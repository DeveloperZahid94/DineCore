import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { DIET_LABEL, type Diet } from './diet';

/**
 * The familiar square food mark: green dot = vegetarian, yellow = egg,
 * red triangle = non-vegetarian. Shape AND colour differ, so it does not rely
 * on colour alone.
 */
@Component({
  selector: 'dc-diet-mark',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { role: 'img', '[attr.aria-label]': 'label()', '[attr.title]': 'label()', '[attr.data-diet]': 'diet()' },
  template: `<span class="in" aria-hidden="true"></span>`,
  styles: `
    :host { display: inline-grid; place-items: center; flex: none; width: 16px; height: 16px; border: 1.6px solid var(--c); border-radius: 3px;
      background: rgb(255 255 255 / 0.92); --c: var(--dc-success); }
    :host([data-diet='egg']) { --c: var(--dc-warning); }
    :host([data-diet='non_veg']) { --c: var(--dc-danger); }
    .in { width: 8px; height: 8px; border-radius: 50%; background: var(--c); }
    :host([data-diet='non_veg']) .in { border-radius: 0; width: 9px; height: 8px; clip-path: polygon(50% 0, 100% 100%, 0 100%); }
  `,
})
export class DietMarkComponent {
  readonly diet = input.required<Diet>();
  protected readonly label = computed(() => DIET_LABEL[this.diet()]);
}
