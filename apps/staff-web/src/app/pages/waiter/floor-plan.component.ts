import { ChangeDetectionStrategy, Component, ElementRef, computed, input, output, viewChild } from '@angular/core';
import { autoPlace } from './floor-shared';

export { autoPlace };

export type { PlanShape, PlanTable } from './floor-shared';
import type { PlanTable } from './floor-shared';

export interface PlanMove { id: string; x: number; y: number }

const clamp = (v: number) => Math.min(96, Math.max(4, Math.round(v * 10) / 10));

/**
 * A room drawn to scale: tables sit where they really are, coloured by state.
 * Live mode: tap a table. Edit mode: drag tables (or use the arrow keys) to place them.
 */
@Component({
  selector: 'dc-floor-plan',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="plan" #canvas [class.editing]="editable()" role="group" [attr.aria-label]="label()">
      <svg class="links" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        @for (l of links(); track l.id) { <line [attr.x1]="l.x1" [attr.y1]="l.y1" [attr.x2]="l.x2" [attr.y2]="l.y2" /> }
      </svg>
      @for (t of tables(); track t.id) {
        <button type="button" class="pt" [attr.data-shape]="t.shape" [attr.data-state]="t.state"
                [class.selected]="t.id === selectedId()" [class.inactive]="t.inactive" [class.alert]="t.alert"
                [style.left.%]="pos().get(t.id)?.x" [style.top.%]="pos().get(t.id)?.y"
                [style.--seats]="t.seats"
                [attr.aria-label]="t.ariaLabel ?? 'Table ' + t.label"
                [attr.aria-pressed]="editable() ? t.id === selectedId() : null"
                (click)="onClick(t)" (pointerdown)="down($event, t)" (keydown)="key($event, t)">
          <span class="lbl">{{ t.label }}</span>
          @if (t.meta) { <span class="mt">{{ t.meta }}</span> }
          @if (!editable() && t.shape !== 'round') { <span class="seats" aria-hidden="true">{{ t.seats }}</span> }
        </button>
      }
    </div>
  `,
  styles: `
    :host { display: block; }
    .plan {
      position: relative; aspect-ratio: 16 / 9; min-height: 260px; max-height: 72vh; margin-inline: auto; border-radius: var(--dc-radius-lg);
      border: 1px solid var(--dc-border); overflow: hidden; touch-action: none;
      background:
        linear-gradient(var(--dc-border) 1px, transparent 1px) 0 0 / 5% 8%,
        linear-gradient(90deg, var(--dc-border) 1px, transparent 1px) 0 0 / 5% 8%,
        var(--dc-glass);
      box-shadow: var(--dc-highlight);
    }
    @media (max-width: 560px) { .plan { aspect-ratio: 3 / 4; } }
    .editing { outline: 2px dashed color-mix(in oklab, var(--dc-brand) 40%, transparent); outline-offset: 3px; }
    .links { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
    .links line { stroke: var(--st-linked, var(--dc-violet)); stroke-width: 3; stroke-dasharray: 6 5; vector-effect: non-scaling-stroke; }
    .pt {
      --c: var(--st-free, var(--dc-text-faint));
      position: absolute; transform: translate(-50%, -50%);
      display: grid; place-content: center; justify-items: center; gap: 1px;
      min-width: 52px; min-height: 52px;
      padding: 4px; border-radius: 14px; color: var(--dc-text); text-align: center;
      border: 1.5px solid color-mix(in oklab, var(--c) 60%, var(--dc-border));
      background: radial-gradient(circle at 50% 0%, color-mix(in oklab, var(--c) 34%, transparent), transparent 75%), var(--dc-surface-2);
      box-shadow: var(--dc-shadow-sm), 0 0 22px -12px var(--c);
      transition: box-shadow var(--dc-dur), border-color var(--dc-dur), scale var(--dc-dur) var(--dc-ease-out);
      cursor: pointer; user-select: none;
    }
    .pt:hover, .pt:focus-visible { scale: 1.06; box-shadow: var(--dc-shadow-md), 0 0 28px -8px var(--c); }
    .pt[data-shape='round'] { width: max(58px, calc(40px + var(--seats) * 5px)); height: max(58px, calc(40px + var(--seats) * 5px)); border-radius: 50%; }
    .pt[data-shape='rect'] { width: calc(70px + var(--seats) * 8px); height: 52px; }
    .pt[data-shape='square'] { width: calc(48px + var(--seats) * 3px); height: calc(48px + var(--seats) * 3px); }
    .pt[data-state='free'] { border-style: dashed; background: var(--dc-surface); box-shadow: none; }
    .pt[data-state='occupied'] { --c: var(--st-occupied, var(--dc-info)); }
    .pt[data-state='confirm'] { --c: var(--st-confirm, var(--dc-warning)); }
    .pt[data-state='ready'] { --c: var(--st-ready, var(--dc-success)); }
    .pt[data-state='bill'] { --c: var(--st-bill, var(--dc-brand)); }
    .pt[data-state='reserved'] { --c: var(--st-reserved, var(--dc-violet)); border-style: dashed; }
    .pt[data-state='busy'] { --c: var(--st-busy, var(--dc-text-faint)); border-style: dotted; opacity: 0.55; box-shadow: none; }
    .pt[data-state='linked'] { --c: var(--st-linked, var(--dc-violet)); }
    .pt.alert { animation: pulse 2.4s ease-in-out infinite; }
    .pt.inactive { opacity: 0.4; }
    .pt.selected { outline: 3px solid var(--dc-brand); outline-offset: 3px; }
    .editing .pt { cursor: grab; }
    .editing .pt:active { cursor: grabbing; }
    .lbl { font: 700 1.05rem / 1 var(--dc-font-display); letter-spacing: -0.01em; }
    .mt { font-size: 0.66rem; font-weight: 800; color: var(--c); font-variant-numeric: tabular-nums; }
    .seats { position: absolute; top: 3px; right: 6px; font-size: 0.58rem; font-weight: 800; color: var(--dc-text-faint); }
    @keyframes pulse { 50% { box-shadow: var(--dc-shadow-sm), 0 0 0 4px color-mix(in oklab, var(--c) 28%, transparent); } }
    @media (prefers-reduced-motion: reduce) { .pt { transition: none; } .pt.alert { animation: none; } }
  `,
})
export class FloorPlanComponent {
  readonly tables = input.required<PlanTable[]>();
  readonly editable = input(false);
  readonly selectedId = input<string | null>(null);
  readonly label = input('Floor plan');
  readonly picked = output<string>();
  readonly moved = output<PlanMove>();

  private readonly canvas = viewChild.required<ElementRef<HTMLElement>>('canvas');
  protected readonly pos = computed(() => autoPlace(this.tables()));
  protected readonly links = computed(() => {
    const p = this.pos();
    return this.tables().flatMap((t) => {
      const a = p.get(t.id);
      const b = t.linkedToId ? p.get(t.linkedToId) : undefined;
      return a && b ? [{ id: t.id, x1: a.x, y1: a.y, x2: b.x, y2: b.y }] : [];
    });
  });

  private drag: { id: string; pointer: number; moved: boolean } | null = null;

  protected onClick(t: PlanTable) {
    if (this.drag?.moved) return; // the click that ends a drag is not a tap
    this.picked.emit(t.id);
  }

  protected down(e: PointerEvent, t: PlanTable) {
    if (!this.editable() || e.button !== 0) return;
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    this.drag = { id: t.id, pointer: e.pointerId, moved: false };
    this.picked.emit(t.id);
    const rect = this.canvas().nativeElement.getBoundingClientRect();
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== this.drag?.pointer) return;
      this.drag.moved = true;
      this.moved.emit({ id: t.id, x: clamp(((ev.clientX - rect.left) / rect.width) * 100), y: clamp(((ev.clientY - rect.top) / rect.height) * 100) });
    };
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      // Let the click that follows see `moved`, then reset.
      setTimeout(() => (this.drag = null));
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  }

  /** Arrow keys nudge the table (Shift = bigger steps), so placing works without a mouse. */
  protected key(e: KeyboardEvent, t: PlanTable) {
    if (!this.editable()) return;
    const step = e.shiftKey ? 5 : 1;
    const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
    if (!d) return;
    e.preventDefault();
    const p = this.pos().get(t.id);
    if (!p) return;
    this.moved.emit({ id: t.id, x: clamp(p.x + d[0]), y: clamp(p.y + d[1]) });
  }
}
