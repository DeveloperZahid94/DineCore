import { ChangeDetectionStrategy, Component, DOCUMENT, Injectable, inject, input, signal } from '@angular/core';
import { DEFAULT_THEME, type RestaurantLook, themeOf } from '@dinecore/contracts';
import { IconComponent } from './icon.component';

/** Remembered per browser for the staff app and the admin console (the guest menu keeps its own). */
const KEY = 'dc.theme';
const LIGHT_CLASS = 'dc-theme-light';
/** The restaurant's theme, remembered on a staff device so sign-in already wears it. */
const LOOK_KEY = 'dc.look';
const PALETTE_PREFIX = 'dc-palette-';
const HEX = /^#[0-9a-fA-F]{6}$/;

function stored(): 'light' | 'dark' {
  try {
    return localStorage.getItem(KEY) === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

function apply(doc: Document, light: boolean) {
  doc.documentElement.classList.toggle(LIGHT_CLASS, light);
  doc.querySelector('meta[name="color-scheme"]')?.setAttribute('content', light ? 'light' : 'dark');
  syncBrowserBar(doc);
}

/** The phone's address-bar colour follows the canvas (theme and light/dark). */
function syncBrowserBar(doc: Document) {
  const bg = resolveColor(getComputedStyle(doc.documentElement).getPropertyValue('--dc-bg'), '');
  if (bg) doc.querySelector('meta[name="theme-color"]')?.setAttribute('content', bg);
}

/**
 * Dress the page in a restaurant's colours: its theme (.dc-palette-<id> on <html>,
 * see _palettes.scss) and, if the owner set one, their own accent colour over it.
 * remember: keep it on this device for the next visit (staff app).
 */
export function applyRestaurantLook(look: RestaurantLook | null, opts: { remember?: boolean } = {}, doc: Document = document) {
  const root = doc.documentElement;
  const theme = themeOf(look?.theme);
  const brand = look?.brandColor && HEX.test(look.brandColor) ? look.brandColor : null;
  for (const c of [...root.classList]) if (c.startsWith(PALETTE_PREFIX) && c !== PALETTE_PREFIX + theme.id) root.classList.remove(c);
  if (theme.id !== DEFAULT_THEME) root.classList.add(PALETTE_PREFIX + theme.id);
  if (brand) root.style.setProperty('--dc-p-brand', brand);
  else root.style.removeProperty('--dc-p-brand');
  syncBrowserBar(doc);
  if (opts.remember) {
    try {
      localStorage.setItem(LOOK_KEY, JSON.stringify({ theme: theme.id, brandColor: brand }));
    } catch {
      // private mode: this visit only
    }
  }
}

/** Staff app main.ts, before bootstrap: the last restaurant's look, so sign-in wears it with no flash. */
export function applyStoredLook() {
  if (typeof document === 'undefined') return;
  try {
    const look = JSON.parse(localStorage.getItem(LOOK_KEY) ?? 'null') as RestaurantLook | null;
    if (look && typeof look === 'object') applyRestaurantLook(look);
  } catch {
    // nothing stored, or unreadable: the default look
  }
}

let probe: CanvasRenderingContext2D | null | undefined;
/** Any CSS colour → '#rrggbb' (for WebGL and canvas, which cannot read CSS variables). */
export function resolveColor(value: string, fallback: string): string {
  const v = value.trim();
  if (HEX.test(v)) return v.toLowerCase();
  if (!v || typeof document === 'undefined') return fallback;
  probe ??= document.createElement('canvas').getContext('2d');
  if (!probe) return fallback;
  const sentinel = '#010203';
  probe.fillStyle = sentinel;
  probe.fillStyle = v;
  const out = String(probe.fillStyle);
  if (out === sentinel) return fallback;
  if (HEX.test(out)) return out;
  const n = out.match(/[\d.]+/g);
  return n && n.length >= 3 ? '#' + n.slice(0, 3).map((x) => Math.round(+x).toString(16).padStart(2, '0')).join('') : fallback;
}

/** The theme colours in force at an element (default = <html>), as hex. */
export function lookColors(el: Element = document.documentElement) {
  const cs = getComputedStyle(el);
  const get = (name: string, fallback: string) => resolveColor(cs.getPropertyValue(name), fallback);
  return {
    brand: get('--dc-brand', '#ff7a2f'),
    brand2: get('--dc-brand-2', '#ffb547'),
    violet: get('--dc-violet', '#7c5cff'),
    cyan: get('--dc-cyan', '#22d3ee'),
    bg: get('--dc-bg', '#08070a'),
  };
}

/** Calls back (once a frame at most) when the theme or light/dark changes on <html>. Returns the stop function. */
export function onLookChange(callback: () => void): () => void {
  if (typeof MutationObserver === 'undefined') return () => undefined;
  let queued = false;
  const mo = new MutationObserver(() => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      callback();
    });
  });
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] });
  return () => mo.disconnect();
}

/**
 * Call first thing in main.ts, before bootstrap, so a light-theme user never sees
 * a dark flash. (The pages' security policy allows no inline script in index.html.)
 */
export function applyStoredTheme() {
  if (typeof document !== 'undefined') apply(document, stored() === 'light');
}

/** Light or dark for the whole app: the light palette in _tokens.scss, on <html>. */
@Injectable({ providedIn: 'root' })
export class ThemeService {
  private readonly doc = inject(DOCUMENT);
  readonly light = signal(stored() === 'light');

  toggle() {
    this.set(!this.light());
  }

  set(light: boolean) {
    this.light.set(light);
    apply(this.doc, light);
    try {
      localStorage.setItem(KEY, light ? 'light' : 'dark');
    } catch {
      // private mode: this visit only
    }
  }
}

/** Sun / moon button that switches the theme. <dc-theme-toggle /> */
@Component({
  selector: 'dc-theme-toggle',
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <button type="button" [class]="buttonClass()" (click)="theme.toggle()" [attr.aria-pressed]="theme.light()"
            [attr.aria-label]="theme.light() ? 'Switch to dark mode' : 'Switch to light mode'"
            [attr.title]="theme.light() ? 'Dark mode' : 'Light mode'">
      <dc-icon [name]="theme.light() ? 'moon' : 'sun'" [size]="18" />
    </button>
  `,
  styles: `
    :host { display: contents; }
    .round { display: inline-grid; place-items: center; width: 44px; height: 44px; padding: 0; border-radius: var(--dc-radius-pill); }
  `,
})
export class ThemeToggleComponent {
  protected readonly theme = inject(ThemeService);
  /** Classes for the button, to match the bar it sits in. */
  readonly buttonClass = input('dc-btn dc-btn--ghost round');
}
