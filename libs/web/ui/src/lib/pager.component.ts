import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { IconComponent } from './icon.component';
import { PAGE_SIZE, pageCount, pageWindow } from './pager';

/**
 * Page controls for long lists: "Showing 51–100 of 1,234", previous / next,
 * numbered pages and a page-size choice. Pages are 1-based.
 */
@Component({
  selector: 'dc-pager',
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (total() > 0) {
      <nav class="pager" [attr.aria-label]="label()">
        <p class="range">Showing <b>{{ from() }}–{{ to() }}</b> of <b>{{ totalText() }}</b></p>
        <div class="pages">
          <button type="button" class="nav" (click)="go(page() - 1)" [disabled]="page() <= 1" aria-label="Previous page">
            <dc-icon name="chevronDown" [size]="16" class="left" /><span class="txt">Previous</span></button>
          @for (p of numbers(); track $index) {
            @if (p === null) { <span class="gap" aria-hidden="true">…</span> }
            @else {
              <button type="button" class="num" [class.on]="p === page()" [attr.aria-current]="p === page() ? 'page' : null"
                      [attr.aria-label]="'Page ' + p" (click)="go(p)">{{ p }}</button>
            }
          }
          <button type="button" class="nav" (click)="go(page() + 1)" [disabled]="page() >= pages()" aria-label="Next page">
            <span class="txt">Next</span><dc-icon name="chevronDown" [size]="16" class="right" /></button>
        </div>
        @if (sizes().length > 1) {
          <label class="size"><span>Rows</span>
            <select [value]="pageSize()" (change)="sizeChange.emit(+$any($event.target).value)">
              @for (s of sizes(); track s) { <option [value]="s" [selected]="s === pageSize()">{{ s }}</option> }
            </select>
          </label>
        }
      </nav>
    }
  `,
  styles: `
    :host { display: block; }
    .pager { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px 16px; padding: 12px 16px;
      border-top: 1px solid var(--dc-border); font-size: var(--dc-text-sm); color: var(--dc-text-muted); }
    .range b { color: var(--dc-text); font-variant-numeric: tabular-nums; }
    .pages { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
    button { display: inline-flex; align-items: center; justify-content: center; gap: 4px; min-width: 40px; height: 40px; padding: 0 10px;
      border-radius: 12px; border: 1px solid var(--dc-border); background: var(--dc-surface); color: var(--dc-text); font: 700 var(--dc-text-sm) var(--dc-font-sans);
      font-variant-numeric: tabular-nums; cursor: pointer; transition: background var(--dc-dur-fast), border-color var(--dc-dur-fast); }
    button:hover:not(:disabled) { border-color: var(--dc-border-strong); background: var(--dc-surface-2); }
    button:disabled { opacity: 0.4; cursor: default; }
    .num.on { background: var(--dc-text); color: var(--dc-bg); border-color: transparent; }
    .gap { min-width: 24px; text-align: center; color: var(--dc-text-faint); }
    .left { transform: rotate(90deg); } .right { transform: rotate(-90deg); }
    .size { display: inline-flex; align-items: center; gap: 8px;
      select { height: 40px; padding: 0 10px; border-radius: 12px; border: 1px solid var(--dc-border); background: var(--dc-surface); color: var(--dc-text); font-weight: 700; } }
    @media (max-width: 560px) { .txt { display: none; } .num:not(.on) { display: none; } .gap { display: none; } .pager { justify-content: center; } }
  `,
})
export class PagerComponent {
  readonly total = input.required<number>();
  readonly page = input.required<number>();
  readonly pageSize = input.required<number>();
  readonly sizes = input<number[]>([PAGE_SIZE, 25, 50, 100]);
  readonly label = input('Pages');
  readonly pageChange = output<number>();
  readonly sizeChange = output<number>();

  protected readonly pages = computed(() => pageCount(this.total(), this.pageSize()));
  protected readonly numbers = computed(() => pageWindow(this.page(), this.pages()));
  protected readonly from = computed(() => (this.page() - 1) * this.pageSize() + 1);
  protected readonly to = computed(() => Math.min(this.page() * this.pageSize(), this.total()));
  protected readonly totalText = computed(() => this.total().toLocaleString());

  protected go(p: number) {
    if (p >= 1 && p <= this.pages() && p !== this.page()) this.pageChange.emit(p);
  }
}
