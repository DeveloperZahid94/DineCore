import { ChangeDetectionStrategy, Component, afterNextRender, computed, input, signal } from '@angular/core';

let uid = 0;

/** Smooth area sparkline with a gradient fill, a self-drawing stroke and a glowing end point. */
@Component({
  selector: 'dc-area-spark',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <svg [attr.viewBox]="'0 0 ' + w + ' ' + h" preserveAspectRatio="none" role="img" [attr.aria-label]="label()">
      <defs>
        <linearGradient [attr.id]="id + 'f'" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" style="stop-color: var(--spark-color, var(--dc-brand)); stop-opacity: 0.45" />
          <stop offset="100%" style="stop-color: var(--spark-color, var(--dc-brand)); stop-opacity: 0" />
        </linearGradient>
        <linearGradient [attr.id]="id + 's'" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" style="stop-color: var(--dc-brand-soft)" />
          <stop offset="100%" style="stop-color: var(--spark-color, var(--dc-brand))" />
        </linearGradient>
      </defs>
      <path class="area" [attr.d]="paths().area" [attr.fill]="'url(#' + id + 'f)'" />
      <path class="line" [attr.d]="paths().line" [attr.stroke]="'url(#' + id + 's)'" pathLength="1" />
      @if (paths().end; as e) {
        <circle class="halo" [attr.cx]="e.x" [attr.cy]="e.y" r="9" />
        <circle class="dot" [attr.cx]="e.x" [attr.cy]="e.y" r="4" />
      }
    </svg>
  `,
  styles: `
    :host { display: block; width: 100%; height: 100%; }
    svg { width: 100%; height: 100%; overflow: visible; }
    .area { animation: fade 1.2s ease 0.3s both; }
    .line { fill: none; stroke-width: 3; stroke-linecap: round; stroke-dasharray: 1; stroke-dashoffset: 1;
      animation: draw 1.6s cubic-bezier(0.22, 1, 0.36, 1) 0.1s forwards; filter: drop-shadow(0 6px 12px color-mix(in srgb, var(--dc-brand) 55%, transparent)); vector-effect: non-scaling-stroke; }
    .dot { fill: var(--dc-text); animation: fade 0.4s ease 1.5s both; }
    .halo { fill: var(--spark-color, var(--dc-brand)); opacity: 0.35; animation: pulse 2s ease-in-out 1.6s infinite; transform-box: fill-box; transform-origin: center; }
    @keyframes draw { to { stroke-dashoffset: 0; } }
    @keyframes fade { from { opacity: 0; } }
    @keyframes pulse { 50% { transform: scale(1.8); opacity: 0; } }
    @media (prefers-reduced-motion: reduce) { .line { animation: none; stroke-dashoffset: 0; } }
  `,
})
export class AreaSparkComponent {
  readonly values = input.required<number[]>();
  readonly label = input('Trend');
  protected readonly w = 600;
  protected readonly h = 160;
  protected readonly id = `spark${++uid}`;

  protected readonly paths = computed(() => {
    const v = this.values().length > 1 ? this.values() : [0, ...this.values(), 0];
    const max = Math.max(1, ...v);
    const pad = 8;
    const pts = v.map((y, i) => ({ x: (i / (v.length - 1)) * this.w, y: pad + (1 - y / max) * (this.h - pad * 2) }));
    // Catmull-Rom -> cubic Bézier for a smooth, honest curve through every point.
    let line = `M ${pts[0].x} ${pts[0].y}`;
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[i - 1] ?? pts[i];
      const p1 = pts[i];
      const p2 = pts[i + 1];
      const p3 = pts[i + 2] ?? p2;
      const c1 = { x: p1.x + (p2.x - p0.x) / 6, y: Math.min(this.h - pad, p1.y + (p2.y - p0.y) / 6) };
      const c2 = { x: p2.x - (p3.x - p1.x) / 6, y: Math.min(this.h - pad, p2.y - (p3.y - p1.y) / 6) };
      line += ` C ${c1.x} ${c1.y}, ${c2.x} ${c2.y}, ${p2.x} ${p2.y}`;
    }
    const area = `${line} L ${this.w} ${this.h} L 0 ${this.h} Z`;
    return { line, area, end: pts[pts.length - 1] };
  });
}

/** Animated radial gauge (0–100) with a gradient arc. */
@Component({
  selector: 'dc-ring',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <svg viewBox="0 0 120 120" role="img" [attr.aria-label]="label() + ': ' + value() + '%'">
      <defs>
        <linearGradient [attr.id]="id" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" [style.stop-color]="from()" />
          <stop offset="100%" [style.stop-color]="to()" />
        </linearGradient>
      </defs>
      <circle class="track" cx="60" cy="60" r="50" />
      <circle class="arc" cx="60" cy="60" r="50" [attr.stroke]="'url(#' + id + ')'" pathLength="100"
              [style.stroke-dashoffset]="100 - clamped()" />
    </svg>
    <div class="center"><ng-content /></div>
  `,
  styles: `
    :host { position: relative; display: grid; place-items: center; width: var(--ring-size, 132px); aspect-ratio: 1; }
    svg { position: absolute; inset: 0; width: 100%; height: 100%; transform: rotate(-90deg); }
    .track { fill: none; stroke: var(--dc-dots); stroke-width: 10; }
    .arc { fill: none; stroke-width: 10; stroke-linecap: round; stroke-dasharray: 100; stroke-dashoffset: 100;
      transition: stroke-dashoffset 1.4s cubic-bezier(0.22, 1, 0.36, 1); filter: drop-shadow(0 0 8px var(--ring-glow, color-mix(in srgb, var(--dc-brand) 50%, transparent))); }
    .center { position: relative; display: grid; justify-items: center; text-align: center; line-height: 1.1; }
  `,
})
export class RingComponent {
  readonly value = input(0);
  readonly label = input('');
  /** Gradient ends: any CSS colour, tokens included. */
  readonly from = input('var(--dc-brand-soft)');
  readonly to = input('var(--dc-brand)');
  protected readonly id = `ring${++uid}`;
  private readonly mounted = signal(false);
  /** Starts empty, then sweeps to the value (so the arc animates on first paint too). */
  protected readonly clamped = computed(() => (this.mounted() ? Math.max(0, Math.min(100, this.value())) : 0));

  constructor() {
    afterNextRender(() => requestAnimationFrame(() => this.mounted.set(true)));
  }
}
