import { ChangeDetectionStrategy, Component, ElementRef, Renderer2, effect, inject, input } from '@angular/core';
import { ICONS, type IconName } from './icons';

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * <dc-icon name="chef" [size]="20" />  — crisp Lucide icons, built with the DOM API
 * (no innerHTML, so nothing to sanitise). Decorative by default; pass [label] to announce it.
 */
@Component({
  selector: 'dc-icon',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: '',
  host: { class: 'dc-icon', '[attr.role]': 'label() ? "img" : null', '[attr.aria-label]': 'label() || null', '[attr.aria-hidden]': 'label() ? null : "true"' },
  styles: `:host { display: inline-flex; flex: none; line-height: 0; color: inherit; }`,
})
export class IconComponent {
  readonly name = input.required<IconName>();
  readonly size = input(20);
  readonly stroke = input(1.75);
  readonly label = input<string>('');
  /** Solid shape (e.g. a filled star) instead of an outline. */
  readonly filled = input(false);

  private readonly el = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly r = inject(Renderer2);

  constructor() {
    effect(() => {
      const node = ICONS[this.name()];
      this.el.replaceChildren();
      const svg = this.r.createElement('svg', SVG_NS) as SVGElement;
      const attrs: Record<string, string> = {
        xmlns: SVG_NS, width: String(this.size()), height: String(this.size()), viewBox: '0 0 24 24', fill: this.filled() ? 'currentColor' : 'none',
        stroke: 'currentColor', 'stroke-width': String(this.stroke()), 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
      };
      for (const [k, v] of Object.entries(attrs)) svg.setAttribute(k, v);
      for (const [tag, a] of node) {
        const child = this.r.createElement(tag, SVG_NS) as SVGElement;
        for (const [k, v] of Object.entries(a)) child.setAttribute(k, String(v));
        svg.appendChild(child);
      }
      this.el.appendChild(svg);
    });
  }
}
