import { ChangeDetectionStrategy, Component, ElementRef, ViewEncapsulation, inject, input, output, signal, viewChild } from '@angular/core';
import type { ReportHead } from '@dinecore/contracts';
import { BranchStore } from '@dinecore/web-core';
import { IconComponent } from '@dinecore/ui';
import { ReportFilters } from './report-filters';
import { periodLabel, printElement } from './report-util';

/**
 * The frame every finance report shares: title, period and branch, CSV and Print, and the
 * "paper" (everything inside it is what gets printed, with the restaurant's name and tax
 * number on top). Report pages put their tables inside; extra filters go in [filters].
 */
@Component({
  selector: 'dc-report-frame',
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  encapsulation: ViewEncapsulation.None,
  template: `
    <section class="dc-page rpt">
      <header class="rpt-top">
        <div><h1>{{ title() }}</h1><p class="dc-muted">{{ description() }}</p></div>
        <div class="rpt-actions">
          <button type="button" class="dc-btn" (click)="csv.emit()" [disabled]="!head() || busy()"><dc-icon name="download" [size]="16" />CSV</button>
          <button type="button" class="dc-btn" (click)="print()" [disabled]="!head() || busy()"><dc-icon name="print" [size]="16" />{{ busy() ? 'Preparing…' : 'Print / PDF' }}</button>
        </div>
      </header>

      <div class="rpt-filters" role="group" aria-label="Report period">
        <label class="dc-field"><span>Period</span>
          <select class="dc-select" [value]="f.preset()" (change)="f.apply($any($event.target).value)">
            @for (p of f.presets(); track p.value) { <option [value]="p.value" [selected]="p.value === f.preset()">{{ p.label }}</option> }
          </select></label>
        <label class="dc-field"><span>From</span>
          <input class="dc-input" type="date" [value]="f.from()" [max]="f.to()" (change)="dates($any($event.target).value, f.to())" /></label>
        <label class="dc-field"><span>To</span>
          <input class="dc-input" type="date" [value]="f.to()" [min]="f.from()" (change)="dates(f.from(), $any($event.target).value)" /></label>
        @if (branches.branches().length > 1) {
          <label class="dc-field"><span>Branch</span>
            <select class="dc-select" [value]="oneBranch() ? (f.branchId() || branches.currentId()) : f.branchId()"
                    (change)="f.branchId.set($any($event.target).value)">
              @if (!oneBranch()) { <option value="" [selected]="!f.branchId()">All branches</option> }
              @for (b of branches.branches(); track b.id) {
                <option [value]="b.id" [selected]="b.id === (oneBranch() ? (f.branchId() || branches.currentId()) : f.branchId())">{{ b.name }}</option>
              }
            </select></label>
        }
        <ng-content select="[filters]" />
      </div>

      @if (error()) { <p class="dc-alert" role="alert">{{ error() }}</p> }

      <div #paper class="rpt-paper" [class.dim]="loading()" [attr.aria-busy]="loading()">
        @if (head(); as h) {
          <div class="rpt-print-head">
            <h1>{{ title() }}</h1>
            <p class="who">{{ h.restaurant }}@if (h.taxNumber) { · {{ h.taxLabel || 'Tax number' }} {{ h.taxNumber }} }</p>
            <p>{{ h.allBranches ? 'All branches' : h.branches.join(', ') }} · {{ period(h) }} · amounts in {{ h.currency }}</p>
            <p>Printed {{ printedAt() }}</p>
          </div>
          <p class="rpt-meta dc-faint no-print">{{ h.allBranches ? 'All branches' : h.branches.join(', ') }} · {{ period(h) }} · amounts in {{ h.currency }}</p>
        }
        <ng-content />
      </div>
    </section>
  `,
  styles: `
    .rpt .rpt-top { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: var(--dc-space-3); margin-bottom: var(--dc-space-4); }
    .rpt .rpt-top h1 { margin: 0 0 4px; font-size: var(--dc-text-2xl); }
    .rpt .rpt-top p { margin: 0; max-width: 70ch; }
    .rpt .rpt-actions { display: flex; gap: 8px; flex-wrap: wrap; }
    .rpt .rpt-filters { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 10px 12px; padding: 12px 14px; margin-bottom: var(--dc-space-4);
      border: 1px solid var(--dc-border); border-radius: var(--dc-radius-lg); background: var(--dc-surface); }
    .rpt .rpt-filters .dc-field { margin: 0; min-width: 150px; flex: 0 1 auto; }
    .rpt .rpt-filters .dc-select, .rpt .rpt-filters .dc-input { min-height: 44px; }
    .rpt .rpt-paper { transition: opacity var(--dc-dur); }
    .rpt .rpt-paper.dim { opacity: 0.55; }
    .rpt .rpt-print-head { display: none; }
    .rpt .rpt-meta { margin: 0 0 var(--dc-space-3); font-size: var(--dc-text-sm); }
    .rpt h2 { font-size: var(--dc-text-lg); margin: var(--dc-space-5) 0 var(--dc-space-2); }
    .rpt .rpt-note { color: var(--dc-text-faint); font-size: var(--dc-text-sm); margin: 6px 0; }
    .rpt .rpt-summary { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 10px; margin-bottom: var(--dc-space-3); }
    .rpt .rpt-summary div { padding: 10px 14px; border: 1px solid var(--dc-border); border-radius: var(--dc-radius-md); background: var(--dc-surface); }
    .rpt .rpt-summary span { display: block; color: var(--dc-text-faint); font-size: var(--dc-text-xs); font-weight: 700; text-transform: uppercase; letter-spacing: .04em; }
    .rpt .rpt-summary strong { font-size: var(--dc-text-lg); font-variant-numeric: tabular-nums; }
    .rpt .rpt-table-wrap { overflow-x: auto; border: 1px solid var(--dc-border); border-radius: var(--dc-radius-lg); background: var(--dc-bg-raised); }
    .rpt table { width: 100%; border-collapse: collapse; font-size: var(--dc-text-sm); }
    .rpt th, .rpt td { padding: 9px 12px; border-bottom: 1px solid var(--dc-border); text-align: left; vertical-align: top; }
    .rpt th { position: sticky; top: 0; background: var(--dc-bg-raised); color: var(--dc-text-faint); font-size: var(--dc-text-xs); font-weight: 800;
      text-transform: uppercase; letter-spacing: .04em; white-space: nowrap; }
    .rpt td.num, .rpt th.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
    .rpt tfoot td, .rpt tr.total td { font-weight: 800; border-top: 2px solid var(--dc-border-strong); border-bottom: 0; background: var(--dc-surface); }
    .rpt tr.sub td { font-weight: 800; background: color-mix(in oklab, var(--dc-surface) 70%, transparent); }
    .rpt tr.indent td:first-child { padding-left: 28px; }
    .rpt .neg { color: var(--dc-danger); }
    .rpt .pos { color: var(--dc-success); }
    .rpt .rpt-badge { display: inline-block; padding: 1px 8px; border-radius: var(--dc-radius-pill); font-size: var(--dc-text-xs); font-weight: 800;
      border: 1px solid var(--dc-border-strong); color: var(--dc-text-muted); }
    .rpt .rpt-badge.warn { border-color: color-mix(in oklab, var(--dc-warning) 60%, transparent); color: var(--dc-warning); }
    .rpt .rpt-empty { padding: 28px; text-align: center; color: var(--dc-text-faint); }
    .rpt .rpt-pager { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 10px 12px; font-size: var(--dc-text-sm); color: var(--dc-text-muted); }
    .rpt .rpt-pager div { display: flex; gap: 8px; }
    @media (max-width: 640px) {
      .rpt .rpt-filters { display: grid; grid-template-columns: 1fr 1fr; }
      .rpt .rpt-filters .dc-field { min-width: 0; }
      .rpt .rpt-filters > .dc-field:first-child { grid-column: 1 / -1; }
    }
    @media (prefers-reduced-motion: reduce) { .rpt .rpt-paper { transition: none; } }
  `,
})
export class ReportFrameComponent {
  protected readonly f = inject(ReportFilters);
  protected readonly branches = inject(BranchStore);
  private readonly paper = viewChild.required<ElementRef<HTMLElement>>('paper');

  readonly title = input.required<string>();
  readonly description = input('');
  readonly head = input<ReportHead | null>(null);
  readonly loading = input(false);
  readonly error = input('');
  /** Reports that need one branch (payroll) leave out "All branches". */
  readonly oneBranch = input(false);
  /** Runs before printing, e.g. to load every row of a long list. Returning false cancels. */
  readonly beforePrint = input<(() => Promise<boolean | void>) | null>(null);
  readonly afterPrint = input<(() => void) | null>(null);
  readonly csv = output<void>();

  protected readonly busy = signal(false);
  protected readonly printedAt = signal(new Date().toLocaleString());

  protected dates(from: string, to: string) {
    if (from && to) this.f.setDates(from, to);
  }

  protected period(h: ReportHead) {
    return periodLabel(h.from, h.to);
  }

  protected async print() {
    this.busy.set(true);
    this.printedAt.set(new Date().toLocaleString());
    try {
      if ((await this.beforePrint()?.()) === false) return;
      // Let the extra rows render before copying them.
      await new Promise((r) => setTimeout(r, 50));
      printElement(this.paper().nativeElement, `${this.title()} · ${this.head()?.restaurant ?? ''}`);
    } finally {
      this.afterPrint()?.();
      this.busy.set(false);
    }
  }
}
