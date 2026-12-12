import { IconComponent } from './icon.component';
import {
  ChangeDetectionStrategy,
  Component,
  CUSTOM_ELEMENTS_SCHEMA,
  OnInit,
  input,
  signal,
} from '@angular/core';

let loader: Promise<unknown> | undefined;
/** model-viewer (+ three.js) is ~1 MB, so it is loaded only when a 3D view is first opened. */
const loadModelViewer = () => (loader ??= import('@google/model-viewer'));

/**
 * Interactive 3D dish viewer with AR ("view it on your table") on supported phones
 * (WebXR on Android, Quick Look on iOS). Falls back to projected content
 * (e.g. the photo) while loading fails or WebGL is unavailable.
 */
@Component({
  selector: 'dc-model-viewer',
  imports: [IconComponent],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (!failed()) {
      @if (ready()) {
        <model-viewer
          [attr.src]="src()"
          [attr.poster]="poster()"
          [attr.alt]="alt()"
          camera-controls
          auto-rotate
          camera-orbit="25deg 72deg 135%"
          auto-rotate-delay="800"
          rotation-per-second="20deg"
          interaction-prompt="auto"
          touch-action="pan-y"
          shadow-intensity="1.2"
          shadow-softness="0.85"
          exposure="1.05"
          tone-mapping="aces"
          ar
          ar-modes="webxr scene-viewer quick-look"
          (load)="loaded.set(true)"
          (error)="failed.set(true)"
        >
          <button slot="ar-button" class="ar-btn" type="button">
            <dc-icon name="box" [size]="16" /> View on your table
          </button>
          <div slot="progress-bar"></div>
        </model-viewer>
      }
      @if (!loaded()) {
        <div class="loading" role="status">
          <span class="orb" aria-hidden="true"></span>
          <span>Preparing 3D view…</span>
        </div>
      }
      <span class="hint" [class.hint--show]="loaded()" aria-hidden="true"
        >Drag to rotate · Pinch to zoom</span
      >
    } @else {
      <ng-content />
    }
  `,
  styles: `
    :host {
      position: relative;
      display: block;
      width: 100%;
      height: 100%;
      min-height: 260px;
    }
    model-viewer {
      width: 100%;
      height: 100%;
      --poster-color: transparent;
      background: radial-gradient(
        60% 60% at 50% 55%,
        rgb(255 255 255 / 0.07),
        transparent 70%
      );
    }
    .ar-btn {
      position: absolute;
      left: 50%;
      bottom: 16px;
      transform: translateX(-50%);
      display: inline-flex;
      gap: 8px;
      align-items: center;
      padding: 10px 18px;
      border: 0;
      border-radius: var(--dc-radius-pill);
      background: var(--dc-gradient);
      color: var(--dc-brand-ink);
      font-weight: 700;
      box-shadow: var(--dc-glow);
    }
    .loading {
      position: absolute;
      inset: 0;
      display: grid;
      place-content: center;
      justify-items: center;
      gap: 14px;
      color: var(--dc-text-muted);
      font-size: var(--dc-text-sm);
    }
    .orb {
      width: 56px;
      height: 56px;
      border-radius: 50%;
      background: conic-gradient(
        from 0deg,
        var(--dc-brand),
        var(--dc-brand-2),
        var(--dc-brand)
      );
      mask: radial-gradient(circle, transparent 52%, #000 54%);
      animation: spin 1.1s linear infinite;
    }
    .hint {
      position: absolute;
      top: 12px;
      left: 50%;
      transform: translateX(-50%);
      padding: 6px 12px;
      border-radius: var(--dc-radius-pill);
      background: rgb(0 0 0 / 0.45);
      backdrop-filter: var(--dc-blur);
      font-size: var(--dc-text-xs);
      color: var(--dc-text-muted);
      opacity: 0;
      transition: opacity var(--dc-dur-slow) var(--dc-ease-out) 400ms;
      pointer-events: none;
      white-space: nowrap;
    }
    .hint--show {
      opacity: 1;
    }
    @keyframes spin {
      to {
        transform: rotate(360deg);
      }
    }
  `,
})
export class ModelViewerComponent implements OnInit {
  readonly src = input.required<string>();
  readonly alt = input.required<string>();
  readonly poster = input<string | null>(null);

  protected readonly ready = signal(false);
  protected readonly loaded = signal(false);
  protected readonly failed = signal(false);

  ngOnInit(): void {
    loadModelViewer().then(
      () => this.ready.set(true),
      () => this.failed.set(true),
    );
  }
}
