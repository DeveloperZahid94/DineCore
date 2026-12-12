import { Directive, ElementRef, NgZone, OnDestroy, OnInit, effect, inject, input } from '@angular/core';

const reduced = () => typeof window !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * Cursor-following light: sets --mx / --my on the host so `.dc-spotlight`
 * styles can paint a soft radial highlight and a glowing border where the pointer is.
 */
@Directive({ selector: '[dcSpotlight]', host: { class: 'dc-spotlight' } })
export class SpotlightDirective implements OnInit, OnDestroy {
  private readonly el = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly zone = inject(NgZone);
  private off?: () => void;

  ngOnInit() {
    this.zone.runOutsideAngular(() => {
      const move = (e: PointerEvent) => {
        const r = this.el.getBoundingClientRect();
        this.el.style.setProperty('--mx', `${e.clientX - r.left}px`);
        this.el.style.setProperty('--my', `${e.clientY - r.top}px`);
      };
      this.el.addEventListener('pointermove', move, { passive: true });
      this.off = () => this.el.removeEventListener('pointermove', move);
    });
  }
  ngOnDestroy() {
    this.off?.();
  }
}

/**
 * Animated number: <span [dcCountUp]="1234.5" [decimals]="0" prefix="Rs "></span>
 * Eases from the previous value to the new one (instant for reduced motion).
 */
@Directive({ selector: '[dcCountUp]' })
export class CountUpDirective implements OnDestroy {
  readonly dcCountUp = input<number | null | undefined>(0);
  readonly decimals = input(0);
  readonly prefix = input('');
  readonly suffix = input('');
  readonly locale = input<string | undefined>(undefined);
  /** ISO currency code: formats as money (e.g. 'PKR' -> Rs 1,250). */
  readonly currency = input<string | undefined>(undefined);
  readonly duration = input(900);

  private readonly el = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly zone = inject(NgZone);
  private current = 0;
  private frame = 0;

  constructor() {
    effect(() => {
      const target = Number(this.dcCountUp() ?? 0);
      const cur = this.currency();
      const fmt = new Intl.NumberFormat(this.locale(), {
        ...(cur ? { style: 'currency', currency: cur } : {}),
        minimumFractionDigits: this.decimals(),
        maximumFractionDigits: this.decimals(),
      });
      const render = (v: number) => (this.el.textContent = `${this.prefix()}${fmt.format(v)}${this.suffix()}`);
      cancelAnimationFrame(this.frame);
      if (reduced() || !isFinite(target)) {
        this.current = target;
        render(target);
        return;
      }
      const from = this.current;
      const start = performance.now();
      const dur = this.duration();
      this.zone.runOutsideAngular(() => {
        const step = (now: number) => {
          const p = Math.min(1, (now - start) / dur);
          const e = 1 - Math.pow(1 - p, 4);
          this.current = from + (target - from) * e;
          render(this.current);
          if (p < 1) this.frame = requestAnimationFrame(step);
          else this.current = target;
        };
        this.frame = requestAnimationFrame(step);
      });
    });
  }
  ngOnDestroy() {
    cancelAnimationFrame(this.frame);
  }
}

/** Staggered entrance: <div dcReveal [dcRevealIndex]="i"> (CSS does the animation). */
@Directive({ selector: '[dcReveal]', host: { class: 'dc-reveal', '[style.--i]': 'dcRevealIndex()' } })
export class RevealDirective {
  readonly dcRevealIndex = input(0);
}
