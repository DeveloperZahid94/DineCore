import { ChangeDetectionStrategy, Component, input, model } from '@angular/core';
import { DEFAULT_THEME, RESTAURANT_THEMES, type RestaurantThemeId, themeOf } from '@dinecore/contracts';
import { IconComponent } from './icon.component';

let uid = 0;

/**
 * Choosing a restaurant's look (platform console only): a card per theme, each drawn
 * in its own colours (.dc-palette-<id> + .dc-theme-dark re-derive the tokens inside
 * it), and optionally the restaurant's own accent colour over the theme's.
 * <dc-theme-picker [(theme)]="theme" [(brandColor)]="accent" />
 */
@Component({
  selector: 'dc-theme-picker',
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <fieldset class="themes">
      <legend>{{ legend() }}</legend>
      @if (hint()) { <p class="hint">{{ hint() }}</p> }
      <div class="theme-grid">
        @for (th of themes; track th.id) {
          <label class="theme-card dc-theme-dark" [class]="'dc-palette-' + th.id" [class.on]="theme() === th.id">
            <input type="radio" class="dc-sr-only" [name]="group" [value]="th.id" [checked]="theme() === th.id" [disabled]="disabled()" (change)="pick(th.id)" />
            <span class="swatch" aria-hidden="true"><span class="bar"></span><span class="dots"><i></i><i></i><i></i></span></span>
            <span class="theme-name">{{ th.name }} @if (th.id === defaultTheme) { <small>default</small> }</span>
            <span class="theme-mood">{{ th.mood }}</span>
            @if (theme() === th.id) { <span class="tick" aria-hidden="true"><dc-icon name="check" [size]="14" /></span> }
          </label>
        }
      </div>
    </fieldset>
    <div class="accent">
      <label class="dc-check"><input type="checkbox" [checked]="!!brandColor()" [disabled]="disabled()" (change)="setOwn($any($event.target).checked)" /> Use the restaurant's own accent colour</label>
      @if (brandColor(); as c) {
        <div class="color-row">
          <input class="dc-input color" type="color" [value]="c" [disabled]="disabled()" (input)="setHex($any($event.target).value)" aria-label="Accent colour" />
          <input class="dc-input" [value]="c" maxlength="7" [disabled]="disabled()" (change)="setHex($any($event.target).value)" aria-label="Accent colour code" />
        </div>
        <small>Replaces the theme's main colour (buttons, prices). The rest of the theme stays.</small>
      } @else {
        <small>Off: the theme's own colour is used.</small>
      }
    </div>
  `,
  styles: `
    :host { display: flex; flex-direction: column; gap: 16px; }
    .themes { margin: 0; padding: 0; border: 0; min-width: 0; display: flex; flex-direction: column; gap: 10px;
      legend { padding: 0; margin-bottom: 4px; font-weight: 700; font-size: var(--dc-text-sm); } }
    .hint { margin: 0; font-size: var(--dc-text-xs); color: var(--dc-text-faint); }
    .theme-grid { display: grid; gap: 10px; grid-template-columns: repeat(auto-fill, minmax(min(170px, 100%), 1fr)); }
    .theme-card {
      position: relative; display: flex; flex-direction: column; gap: 4px; min-height: 44px; padding: 10px 10px 12px; cursor: pointer;
      border-radius: var(--dc-radius-md); border: 1px solid var(--dc-border-strong);
      background: radial-gradient(120% 80% at 0% 0%, color-mix(in oklab, var(--dc-brand) 22%, transparent), transparent 65%), var(--dc-bg);
      color: var(--dc-text); box-shadow: var(--dc-highlight);
      transition: border-color var(--dc-dur-fast), box-shadow var(--dc-dur-fast), transform var(--dc-dur-fast) var(--dc-ease-out);
      &:hover { transform: translateY(-1px); border-color: color-mix(in oklab, var(--dc-brand) 60%, transparent); }
      &:has(input:focus-visible) { outline: 2px solid var(--dc-brand); outline-offset: 3px; }
      &:has(input:disabled) { cursor: default; opacity: 0.7; transform: none; }
      &.on { border-color: var(--dc-brand); box-shadow: var(--dc-highlight), 0 0 0 1px var(--dc-brand), var(--dc-glow); }
      .swatch { display: flex; flex-direction: column; gap: 8px; margin-bottom: 4px; }
      .bar { height: 26px; border-radius: 10px; background: var(--dc-gradient-hot); box-shadow: 0 6px 16px -8px var(--dc-brand); }
      .dots { display: flex; gap: 5px;
        i { width: 14px; height: 14px; border-radius: 50%; border: 1px solid var(--dc-border-strong); background: var(--dc-brand); }
        i:nth-child(2) { background: var(--dc-violet); } i:nth-child(3) { background: var(--dc-cyan); } }
      .theme-name { font: 600 1rem/1.2 var(--dc-font-display); display: flex; align-items: center; gap: 6px;
        small { font: 700 0.625rem/1 var(--dc-font-sans); letter-spacing: 0.06em; text-transform: uppercase; color: var(--dc-text-faint); } }
      .theme-mood { font-size: var(--dc-text-xs); line-height: 1.35; color: var(--dc-text-muted); }
      .tick { position: absolute; top: 8px; right: 8px; display: grid; place-items: center; width: 22px; height: 22px; border-radius: 50%;
        background: var(--dc-brand); color: var(--dc-brand-ink); }
    }
    .accent { display: flex; flex-direction: column; gap: 10px; small { font-size: var(--dc-text-xs); color: var(--dc-text-faint); } }
    .color-row { display: grid; grid-template-columns: 56px minmax(0, 160px); gap: 8px; .color { padding: 4px; height: 44px; } }
    @media (prefers-reduced-motion: reduce) { .theme-card:hover { transform: none; } }
  `,
})
export class ThemePickerComponent {
  readonly theme = model<RestaurantThemeId>(DEFAULT_THEME);
  /** The restaurant's own accent colour over the theme's; null = the theme's own. */
  readonly brandColor = model<string | null>(null);
  readonly legend = input('Theme');
  readonly hint = input('');
  readonly disabled = input(false);

  protected readonly themes = RESTAURANT_THEMES;
  protected readonly defaultTheme = DEFAULT_THEME;
  protected readonly group = `dc-theme-${++uid}`;

  /** A new theme brings its own colours: an accent picked for the old one would clash. */
  protected pick(id: RestaurantThemeId) {
    this.theme.set(id);
    this.brandColor.set(null);
  }

  protected setOwn(on: boolean) {
    this.brandColor.set(on ? themeOf(this.theme()).brand : null);
  }

  protected setHex(value: string) {
    const v = value.trim();
    if (/^#[0-9a-fA-F]{6}$/.test(v)) this.brandColor.set(v.toLowerCase());
  }
}
