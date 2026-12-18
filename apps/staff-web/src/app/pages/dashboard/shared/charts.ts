import {
  ChangeDetectionStrategy, Component, ElementRef, OnDestroy, afterNextRender, computed, inject, input, signal,
} from '@angular/core';

export interface ChartPoint {
  /** Axis label (short). */
  label: string;
  value: number;
  /** Tooltip heading (defaults to label). */
  title?: string;
  /** Tooltip value text (defaults to the formatted value). */
  detail?: string;
}

/** Clean axis ticks: 0 and 3–4 round steps covering max. */
function niceTicks(max: number): number[] {
  if (max <= 0) return [0, 1];
  const rough = max / 4;
  const pow = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * pow).find((s) => s >= rough) ?? rough;
  const ticks: number[] = [];
  for (let v = 0; v <= max + step * 0.0001; v += step) ticks.push(Math.round(v * 1000) / 1000);
  if (ticks[ticks.length - 1] < max) ticks.push(ticks[ticks.length - 1] + step);
  return ticks;
}

const axisFmt = (v: number) =>
  new Intl.NumberFormat('en', { notation: v >= 10_000 ? 'compact' : 'standard', maximumFractionDigits: 1 }).format(v);

/**
 * Single-series column chart over time (or categories). Switches to a 2px line
 * with a 10% wash when there are too many points for readable columns.
 * Hover / keyboard focus shows a tooltip; "Table" shows the same data as a table.
 */
@Component({
  selector: 'dc-column-chart',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="viz" [style.height.px]="height()">
      @if (showTable()) {
        <div class="dc-table-wrap table">
          <table class="dc-table">
            <thead><tr><th scope="col">{{ labelHeader() }}</th><th scope="col" class="num">{{ valueHeader() }}</th></tr></thead>
            <tbody>
              @for (p of points(); track $index) {
                <tr><td>{{ p.title ?? p.label }}</td><td class="num">{{ p.detail ?? format()(p.value) }}</td></tr>
              }
            </tbody>
          </table>
        </div>
      } @else if (points().length === 0 || allZero()) {
        <div class="empty">{{ emptyText() }}</div>
      } @else {
        <svg [attr.width]="width()" [attr.height]="height()" role="img" [attr.aria-label]="ariaLabel()">
          <defs>
            <linearGradient id="dcColGrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" style="stop-color: var(--dc-brand-soft)" />
              <stop offset="100%" style="stop-color: var(--dc-brand); stop-opacity: 0.55" />
            </linearGradient>
          </defs>
          @for (t of geo().ticks; track t.v) {
            <line class="grid" [attr.x1]="pad.l" [attr.x2]="width() - pad.r" [attr.y1]="t.y" [attr.y2]="t.y" />
            <text class="tick" [attr.x]="pad.l - 8" [attr.y]="t.y" dy="0.32em" text-anchor="end">{{ t.label }}</text>
          }
          @if (geo().mode === 'columns') {
            @for (b of geo().bars; track $index) {
              <path class="bar" [attr.d]="b.d" [class.dim]="hover() !== null && hover() !== $index" />
            }
          } @else {
            <path class="area" [attr.d]="geo().area" />
            <path class="line" [attr.d]="geo().line" />
            @if (hover() !== null) {
              <line class="cross" [attr.x1]="geo().bars[hover()!].cx" [attr.x2]="geo().bars[hover()!].cx" [attr.y1]="pad.t" [attr.y2]="height() - pad.b" />
              <circle class="dot" [attr.cx]="geo().bars[hover()!].cx" [attr.cy]="geo().bars[hover()!].y" r="5" />
            }
          }
          @for (l of geo().xLabels; track l.i) {
            <text class="tick" [attr.x]="l.x" [attr.y]="height() - pad.b + 18" text-anchor="middle">{{ l.text }}</text>
          }
          @for (b of geo().bars; track $index) {
            <rect class="hit" [attr.x]="b.hx" [attr.y]="pad.t" [attr.width]="b.hw" [attr.height]="height() - pad.t - pad.b"
                  tabindex="0" role="img" [attr.aria-label]="(points()[$index].title ?? points()[$index].label) + ': ' + (points()[$index].detail ?? format()(points()[$index].value))"
                  (mouseenter)="hover.set($index)" (mouseleave)="hover.set(null)" (focus)="hover.set($index)" (blur)="hover.set(null)" />
          }
        </svg>
        @if (hover() !== null) {
          <div class="tip" role="presentation" [style.left.px]="geo().bars[hover()!].cx" [style.top.px]="geo().bars[hover()!].y">
            <span class="t-title">{{ points()[hover()!].title ?? points()[hover()!].label }}</span>
            <span class="t-value"><i class="key" aria-hidden="true"></i>{{ points()[hover()!].detail ?? format()(points()[hover()!].value) }}</span>
          </div>
        }
      }
    </div>
    <button type="button" class="toggle" (click)="showTable.set(!showTable())">{{ showTable() ? 'Show chart' : 'Show as table' }}</button>
  `,
  styleUrl: './charts.scss',
})
export class ColumnChartComponent implements OnDestroy {
  readonly points = input.required<ChartPoint[]>();
  readonly ariaLabel = input('Chart');
  readonly height = input(240);
  readonly format = input<(v: number) => string>(axisFmt);
  readonly labelHeader = input('Label');
  readonly valueHeader = input('Value');
  readonly emptyText = input('No data for this period yet.');

  protected readonly pad = { t: 16, r: 12, b: 30, l: 48 };
  protected readonly width = signal(600);
  protected readonly hover = signal<number | null>(null);
  protected readonly showTable = signal(false);
  protected readonly allZero = computed(() => this.points().every((p) => !p.value));
  private observer?: ResizeObserver;
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  constructor() {
    afterNextRender(() => {
      this.observer = new ResizeObserver((entries) => this.width.set(Math.max(240, Math.floor(entries[0].contentRect.width))));
      this.observer.observe(this.host);
    });
  }

  ngOnDestroy() {
    this.observer?.disconnect();
  }

  protected readonly geo = computed(() => {
    const pts = this.points();
    const w = this.width();
    const h = this.height();
    const { t, r, b, l } = this.pad;
    const plotW = w - l - r;
    const plotH = h - t - b;
    const ticksV = niceTicks(Math.max(...pts.map((p) => p.value), 0));
    const top = ticksV[ticksV.length - 1] || 1;
    const y = (v: number) => t + plotH - (v / top) * plotH;
    const band = plotW / Math.max(pts.length, 1);
    const mode: 'columns' | 'line' = band >= 8 ? 'columns' : 'line';
    const bw = Math.max(2, Math.min(24, band - 2)); // 2px surface gap between touching bars
    const base = t + plotH;

    const bars = pts.map((p, i) => {
      const cx = l + band * i + band / 2;
      const yy = y(p.value);
      const hgt = base - yy;
      const x0 = cx - bw / 2;
      const rr = Math.min(4, bw / 2, hgt);
      // 4px rounded data-end, square at the baseline
      const d = hgt <= 0 ? '' :
        `M${x0},${base} V${yy + rr} Q${x0},${yy} ${x0 + rr},${yy} H${x0 + bw - rr} Q${x0 + bw},${yy} ${x0 + bw},${yy + rr} V${base} Z`;
      return { d, cx, y: yy, hx: l + band * i, hw: band };
    });

    const line = mode === 'line' ? bars.map((p, i) => `${i ? 'L' : 'M'}${p.cx},${p.y}`).join(' ') : '';
    const area = mode === 'line' && bars.length ? `${line} L${bars[bars.length - 1].cx},${base} L${bars[0].cx},${base} Z` : '';

    const maxLabels = Math.max(2, Math.floor(plotW / 56));
    const every = Math.ceil(pts.length / maxLabels);
    const xLabels = pts
      .map((p, i) => ({ i, x: bars[i].cx, text: p.label }))
      .filter((_, i) => i % every === 0);

    return {
      mode, bars, line, area, xLabels,
      ticks: ticksV.map((v) => ({ v, y: y(v), label: axisFmt(v) })),
    };
  });
}

export interface BarRow {
  label: string;
  value: number;
  /** Text at the bar tip (one number). */
  display: string;
  /** Extra tooltip line, e.g. revenue. */
  detail?: string;
}

/** Horizontal ranked bars (plain HTML): value at the tip, details on hover/focus. */
@Component({
  selector: 'dc-bar-list',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (rows().length === 0) {
      <div class="empty">{{ emptyText() }}</div>
    } @else {
      <ul class="bars" role="list" [attr.aria-label]="ariaLabel()">
        @for (r of rows(); track r.label) {
          <li tabindex="0" [attr.aria-label]="r.label + ': ' + r.display + (r.detail ? ', ' + r.detail : '')" [attr.title]="r.detail ?? null">
            <span class="name">{{ r.label }}</span>
            <span class="track">
              <span class="fill" [style.width.%]="max() ? (r.value / max()) * 100 : 0"></span>
              <span class="val">{{ r.display }}</span>
            </span>
            @if (r.detail) { <span class="detail">{{ r.detail }}</span> }
          </li>
        }
      </ul>
    }
  `,
  styleUrl: './charts.scss',
})
export class BarListComponent {
  readonly rows = input.required<BarRow[]>();
  readonly ariaLabel = input('Ranking');
  readonly emptyText = input('Nothing to show yet.');
  protected readonly max = computed(() => Math.max(0, ...this.rows().map((r) => r.value)));
}
