import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { SheetComponent } from '@dinecore/ui';

/** Small confirmation dialog: <dc-confirm [open]="..." title="..." (confirmed)="..." (cancelled)="..."> */
@Component({
  selector: 'dc-confirm',
  imports: [SheetComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dc-sheet [open]="open()" [label]="title()" (closed)="cancelled.emit()">
      <div class="body">
        <h2>{{ title() }}</h2>
        <p>{{ message() }}</p>
        <ng-content />
        <div class="actions">
          <button type="button" class="dc-btn" (click)="cancelled.emit()">Cancel</button>
          <button type="button" class="dc-btn" [class.dc-btn--danger]="danger()" [class.dc-btn--primary]="!danger()"
                  [disabled]="busy()" (click)="confirmed.emit()">{{ busy() ? 'Working…' : confirmLabel() }}</button>
        </div>
      </div>
    </dc-sheet>
  `,
  styles: `
    .body { display: flex; flex-direction: column; gap: 14px; padding: 32px var(--dc-gutter) 24px; }
    h2 { font-size: var(--dc-text-xl); padding-right: 40px; }
    p { color: var(--dc-text-muted); }
    .actions { display: flex; justify-content: flex-end; gap: 10px; margin-top: 8px; flex-wrap: wrap; }
  `,
})
export class ConfirmComponent {
  readonly open = input(false);
  readonly title = input.required<string>();
  readonly message = input('');
  readonly confirmLabel = input('Confirm');
  readonly danger = input(true);
  readonly busy = input(false);
  readonly confirmed = output<void>();
  readonly cancelled = output<void>();
}
