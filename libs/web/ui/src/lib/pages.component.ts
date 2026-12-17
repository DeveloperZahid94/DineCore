import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { PagerComponent } from './pager.component';
import type { Paged } from './pager';

/** Page controls for a list made with paged(). Hidden while everything fits on one page. */
@Component({
  selector: 'dc-pages',
  imports: [PagerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (of(); as p) {
      @if (p.total() > p.size) {
        <dc-pager [total]="p.total()" [page]="p.page()" [pageSize]="p.size" [sizes]="[]" [label]="label()" (pageChange)="p.go($event)" />
      }
    }
  `,
  styles: ':host { display: block; }',
})
export class PagesComponent {
  readonly of = input.required<Paged<unknown>>();
  readonly label = input('Pages');
}
