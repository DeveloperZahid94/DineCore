import { ChangeDetectionStrategy, Component, ElementRef, effect, inject, viewChild } from '@angular/core';
import { ToastService } from '@dinecore/web-core';
import { IconComponent } from './icon.component';

/**
 * Place once in the app shell: <dc-toasts />
 * The stack is a popover, so it shows in the browser's top layer: above an open sheet and its
 * blurred backdrop, not behind them.
 */
@Component({
  selector: 'dc-toasts',
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div #stack class="stack" popover="manual" aria-live="polite" aria-atomic="false">
      @for (t of toasts.toasts(); track t.id) {
        <div class="toast" [attr.data-kind]="t.kind" role="status">
          <span class="dot" aria-hidden="true"><dc-icon [name]="t.kind === 'success' ? 'check' : t.kind === 'error' ? 'alert' : 'info'" [size]="14" /></span>
          <span class="text">{{ t.text }}</span>
          <button type="button" aria-label="Dismiss" (click)="toasts.dismiss(t.id)"><dc-icon name="close" [size]="16" /></button>
        </div>
      }
    </div>
  `,
  styles: `
    .stack { position: fixed; z-index: var(--dc-z-toast); inset: auto 16px calc(16px + env(safe-area-inset-bottom)) auto;
      margin: 0; padding: 0; border: 0; background: none; color: inherit; overflow: visible;
      display: flex; flex-direction: column; gap: 10px; width: min(420px, calc(100vw - 32px)); }
    .toast { display: flex; align-items: center; gap: 12px; padding: 12px 12px 12px 16px; border-radius: var(--dc-radius-md);
      background: var(--dc-toast); backdrop-filter: var(--dc-blur); border: 1px solid var(--dc-border-strong);
      box-shadow: var(--dc-shadow-lg); animation: in var(--dc-dur-slow) var(--dc-ease-out); font-size: var(--dc-text-sm); font-weight: 600; }
    .dot { display: grid; place-items: center; width: 26px; height: 26px; border-radius: 50%; flex: none; color: var(--dc-bg-raised); background: var(--dc-info); }
    [data-kind='success'] .dot { background: var(--dc-success); }
    [data-kind='error'] .dot { background: var(--dc-danger); }
    .text { flex: 1; }
    button { border: 0; background: none; color: var(--dc-text-faint); width: 28px; height: 28px; }
    @keyframes in { from { opacity: 0; transform: translateY(12px) scale(0.98); } }
  `,
})
export class ToastsComponent {
  protected readonly toasts = inject(ToastService);
  private readonly stack = viewChild.required<ElementRef<HTMLElement>>('stack');

  constructor() {
    effect(() => {
      const el = this.stack().nativeElement;
      const any = this.toasts.toasts().length > 0;
      if (typeof el.showPopover !== 'function') return; // older browsers: a plain fixed element
      // Shown again for each new message, so it sits above a sheet opened after it.
      if (el.matches(':popover-open')) el.hidePopover();
      if (any) el.showPopover();
    });
  }
}
