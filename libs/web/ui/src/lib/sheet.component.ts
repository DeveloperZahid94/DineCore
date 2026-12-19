import { IconComponent } from './icon.component';
import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  InjectionToken,
  effect,
  inject,
  input,
  output,
  viewChild,
} from '@angular/core';

/**
 * Whether a tap outside a sheet closes it (default yes). The staff app provides
 * false: its sheets hold forms, bills and payments, so they close only with their
 * Close / Cancel buttons (or Esc).
 */
export const SHEET_CLOSE_ON_BACKDROP = new InjectionToken<boolean>('SHEET_CLOSE_ON_BACKDROP', {
  providedIn: 'root',
  factory: () => true,
});

/**
 * Accessible modal built on the native <dialog> element (focus trap, Esc,
 * inert background for free). Bottom sheet on phones, centred panel on larger
 * screens. Where allowed (SHEET_CLOSE_ON_BACKDROP), tapping the backdrop closes it,
 * but only a tap that both starts and ends there: a text selection dragged out of a
 * field, or the stray click a phone sends after the keyboard or a picker closes, must
 * not throw away what was typed.
 */
@Component({
  selector: 'dc-sheet',
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  // Backdrop click is a mouse convenience; keyboard users close with Esc (native
  // <dialog> 'cancel' event) or the labelled Close button.
  template: `
    <!-- eslint-disable-next-line @angular-eslint/template/click-events-have-key-events, @angular-eslint/template/interactive-supports-focus -->
    <dialog
      #dialog
      [attr.aria-label]="label()"
      [class.wide]="wide()"
      [class.xl]="xl()"
      (cancel)="$event.preventDefault(); closed.emit()"
      (pointerdown)="onPress($event)"
      (click)="onBackdrop($event)"
    >
      <div class="panel">
        <span class="grabber" aria-hidden="true"></span>
        <button
          class="close"
          type="button"
          aria-label="Close"
          (click)="closed.emit()"><dc-icon name="close" [size]="18" /></button>
        <ng-content />
      </div>
    </dialog>
  `,
  styles: `
    dialog {
      padding: 0;
      border: 0;
      background: transparent;
      color: inherit;
      width: 100%;
      max-width: 100%;
      max-height: 100dvh;
      margin: auto auto 0;
      overflow: visible;
    }
    dialog::backdrop {
      background: rgb(0 0 0 / 0.55);
      backdrop-filter: blur(6px);
      animation: fade var(--dc-dur) var(--dc-ease-out);
    }
    dialog[open] .panel {
      animation: rise var(--dc-dur-slow) var(--dc-ease-out);
    }
    .panel {
      position: relative;
      max-height: 92dvh;
      overflow: auto;
      overscroll-behavior: contain;
      background: linear-gradient(180deg, var(--dc-sheet-top) 0%, var(--dc-bg-raised) 40%);
      border: 1px solid var(--dc-border);
      border-radius: var(--dc-radius-xl) var(--dc-radius-xl) 0 0;
      box-shadow: var(--dc-shadow-lg);
      padding-bottom: env(safe-area-inset-bottom);
    }
    .grabber {
      position: relative;
      z-index: 3;
      display: block;
      margin: 8px auto -13px;
      width: 44px;
      height: 5px;
      border-radius: 3px;
      background: var(--dc-border-strong);
    }
    .close {
      position: absolute;
      top: 14px;
      right: 14px;
      z-index: 4;
      width: 44px;
      height: 44px;
      border-radius: 50%;
      border: 1px solid var(--dc-border-strong);
      background: var(--dc-chrome); display: grid; place-items: center;
      backdrop-filter: var(--dc-blur);
      transition: transform var(--dc-dur-fast) var(--dc-ease-out);
    }
    .close:hover {
      transform: rotate(90deg);
    }
    @media (min-width: 768px) {
      dialog {
        margin: auto;
        width: min(560px, calc(100% - 48px));
      }
      dialog.wide {
        width: min(1040px, calc(100% - 48px));
      }
      dialog.xl {
        width: min(1240px, calc(100% - 48px));
      }
      .panel {
        border-radius: var(--dc-radius-xl);
        max-height: min(860px, 90dvh);
      }
      dialog.xl .panel {
        max-height: min(1000px, 94dvh);
      }
      .grabber {
        display: none;
      }
      dialog[open] .panel {
        animation-name: pop;
      }
    }
    @keyframes fade {
      from {
        opacity: 0;
      }
    }
    @keyframes rise {
      from {
        transform: translateY(40px);
        opacity: 0;
      }
    }
    @keyframes pop {
      from {
        transform: translateY(16px) scale(0.97);
        opacity: 0;
      }
    }
  `,
})
export class SheetComponent {
  readonly open = input(false);
  readonly label = input.required<string>();
  readonly wide = input(false);
  /** Widest and tallest (a window with tabs, e.g. a restaurant in the platform console). */
  readonly xl = input(false);
  /** Override SHEET_CLOSE_ON_BACKDROP for this sheet (null = the app's choice). */
  readonly closeOnBackdrop = input<boolean | null>(null);
  readonly closed = output<void>();
  private readonly backdropCloses = inject(SHEET_CLOSE_ON_BACKDROP);

  private readonly dialog =
    viewChild.required<ElementRef<HTMLDialogElement>>('dialog');

  constructor() {
    effect(() => {
      const d = this.dialog().nativeElement;
      if (this.open() && !d.open) d.showModal();
      if (!this.open() && d.open) d.close();
    });
  }

  private pressedOutside = false;

  /**
   * A method, not an inline assignment: Angular calls preventDefault() when a
   * template handler evaluates to false, and that stopped every <select> in a
   * sheet from opening (and text selection with the mouse).
   */
  protected onPress(e: PointerEvent): void {
    this.pressedOutside = e.target === this.dialog().nativeElement;
  }

  protected onBackdrop(e: MouseEvent): void {
    const outside = this.pressedOutside && e.target === this.dialog().nativeElement;
    this.pressedOutside = false;
    if (outside && (this.closeOnBackdrop() ?? this.backdropCloses)) this.closed.emit();
  }
}
