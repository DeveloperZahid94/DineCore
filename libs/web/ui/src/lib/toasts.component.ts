import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { ToastService } from '@dinecore/web-core';
import { IconComponent } from './icon.component';

/** Place once in the app shell: <dc-toasts /> */
@Component({
  selector: 'dc-toasts',
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="stack" aria-live="polite" aria-atomic="false">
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
    .stack { position: fixed; z-index: var(--dc-z-toast); right: 16px; bottom: calc(16px + env(safe-area-inset-bottom));
      display: flex; flex-direction: column; gap: 10px; width: min(420px, calc(100vw - 32px)); }
    .toast { display: flex; align-items: center; gap: 12px; padding: 12px 12px 12px 16px; border-radius: var(--dc-radius-md);
      background: rgb(28 25 21 / 0.92); backdrop-filter: var(--dc-blur); border: 1px solid var(--dc-border-strong);
      box-shadow: var(--dc-shadow-lg); animation: in var(--dc-dur-slow) var(--dc-ease-out); font-size: var(--dc-text-sm); font-weight: 600; }
    .dot { display: grid; place-items: center; width: 26px; height: 26px; border-radius: 50%; flex: none; color: #0b0a09; background: var(--dc-info); }
    [data-kind='success'] .dot { background: var(--dc-success); }
    [data-kind='error'] .dot { background: var(--dc-danger); }
    .text { flex: 1; }
    button { border: 0; background: none; color: var(--dc-text-faint); width: 28px; height: 28px; }
    @keyframes in { from { opacity: 0; transform: translateY(12px) scale(0.98); } }
  `,
})
export class ToastsComponent {
  protected readonly toasts = inject(ToastService);
}
