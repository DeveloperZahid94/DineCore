import {
  Directive,
  ElementRef,
  NgZone,
  OnDestroy,
  OnInit,
  inject,
  input,
} from '@angular/core';

/**
 * Premium 3D tilt + light-glare on pointer hover. GPU-only (transform/opacity),
 * runs outside Angular change detection, and is disabled for touch input and
 * for users who prefer reduced motion.
 *
 * Usage: <article dcTilt [dcTiltMax]="10"> … </article>
 * The host gets CSS vars --dc-tilt-x/y (deg) and --dc-glare-x/y (%) to style a glare layer.
 */
@Directive({ selector: '[dcTilt]', host: { class: 'dc-tilt' } })
export class TiltDirective implements OnInit, OnDestroy {
  readonly dcTiltMax = input(8);

  private readonly el =
    inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly zone = inject(NgZone);
  private frame = 0;
  private cleanup: (() => void)[] = [];

  ngOnInit(): void {
    if (
      typeof window === 'undefined' ||
      matchMedia('(prefers-reduced-motion: reduce)').matches
    )
      return;

    this.zone.runOutsideAngular(() => {
      const move = (e: PointerEvent) => {
        if (e.pointerType !== 'mouse') return;
        const r = this.el.getBoundingClientRect();
        const px = (e.clientX - r.left) / r.width;
        const py = (e.clientY - r.top) / r.height;
        cancelAnimationFrame(this.frame);
        this.frame = requestAnimationFrame(() => {
          const max = this.dcTiltMax();
          this.el.style.setProperty(
            '--dc-tilt-x',
            `${((0.5 - py) * max).toFixed(2)}deg`,
          );
          this.el.style.setProperty(
            '--dc-tilt-y',
            `${((px - 0.5) * max).toFixed(2)}deg`,
          );
          this.el.style.setProperty(
            '--dc-glare-x',
            `${(px * 100).toFixed(1)}%`,
          );
          this.el.style.setProperty(
            '--dc-glare-y',
            `${(py * 100).toFixed(1)}%`,
          );
          this.el.classList.add('dc-tilt--active');
        });
      };
      const leave = () => {
        cancelAnimationFrame(this.frame);
        this.el.style.setProperty('--dc-tilt-x', '0deg');
        this.el.style.setProperty('--dc-tilt-y', '0deg');
        this.el.classList.remove('dc-tilt--active');
      };
      this.el.addEventListener('pointermove', move, { passive: true });
      this.el.addEventListener('pointerleave', leave, { passive: true });
      this.cleanup.push(
        () => this.el.removeEventListener('pointermove', move),
        () => this.el.removeEventListener('pointerleave', leave),
      );
    });
  }

  ngOnDestroy(): void {
    cancelAnimationFrame(this.frame);
    this.cleanup.forEach((fn) => fn());
  }
}
