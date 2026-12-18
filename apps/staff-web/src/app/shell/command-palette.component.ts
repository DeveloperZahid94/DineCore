import { ChangeDetectionStrategy, Component, ElementRef, computed, effect, inject, input, output, signal, viewChild } from '@angular/core';
import { Router } from '@angular/router';
import { IconComponent } from '@dinecore/ui';
import type { NavItem } from '../core/nav';

/** ⌘K / Ctrl+K quick navigation. Keyboard-first: type, arrows, Enter, Esc. */
@Component({
  selector: 'dc-command-palette',
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <!-- Like every staff pop-up, it closes with its Close button (or Esc), not a tap outside. -->
    <dialog #dlg class="palette" aria-label="Jump to" (cancel)="$event.preventDefault(); closed.emit()">
      <div class="box">
        <label class="search">
          <dc-icon name="search" [size]="18" />
          <span class="dc-sr-only">Search pages</span>
          <input #q type="text" placeholder="Jump to…" autocomplete="off" [value]="query()" (input)="query.set($any($event.target).value); active.set(0)"
                 (keydown)="key($event)" role="combobox" aria-controls="cmd-list" [attr.aria-activedescendant]="'cmd-' + active()" aria-expanded="true" />
          <button type="button" class="shut" aria-label="Close" title="Close (Esc)" (click)="closed.emit()"><dc-icon name="close" [size]="18" /></button>
        </label>
        <ul id="cmd-list" role="listbox">
          @for (item of results(); track item.path; let i = $index) {
            <!-- Combobox pattern: the keyboard stays in the input (arrows + Enter); clicks are a pointer shortcut. -->
            <!-- eslint-disable-next-line @angular-eslint/template/click-events-have-key-events, @angular-eslint/template/interactive-supports-focus -->
            <li [id]="'cmd-' + i" role="option" [attr.aria-selected]="i === active()" [class.on]="i === active()"
                (pointerenter)="active.set(i)" (click)="go(item)">
              <span class="dc-icon-tile" [class.dc-icon-tile--brand]="i === active()"><dc-icon [name]="item.icon" [size]="18" /></span>
              <span class="text"><strong>{{ item.label }}</strong><small>{{ item.hint }}</small></span>
              <span class="group">{{ item.group }}</span>
              <dc-icon name="arrowRight" [size]="16" class="go" />
            </li>
          } @empty {
            <li class="none">No matching pages</li>
          }
        </ul>
        <footer><span><kbd>↑</kbd><kbd>↓</kbd> move</span><span><kbd>↵</kbd> open</span><span><kbd>Ctrl</kbd><kbd>K</kbd> toggle</span><span><kbd>Esc</kbd> close</span></footer>
      </div>
    </dialog>
  `,
  styles: `
    dialog { padding: 0; border: 0; background: transparent; color: inherit; width: min(640px, calc(100% - 24px)); margin: 12vh auto auto; overflow: visible; }
    dialog::backdrop { background: rgb(4 3 6 / 0.6); backdrop-filter: blur(8px); animation: f 200ms ease; }
    dialog[open] .box { animation: pop 320ms var(--dc-ease-out); }
    .box { border-radius: var(--dc-radius-lg); border: 1px solid var(--dc-border-strong); background: var(--dc-glass-strong);
      backdrop-filter: var(--dc-blur); box-shadow: var(--dc-highlight), var(--dc-shadow-lg), 0 0 80px -30px var(--dc-brand); overflow: hidden; }
    .search { display: flex; align-items: center; gap: 12px; padding: 16px 18px; border-bottom: 1px solid var(--dc-border); color: var(--dc-text-faint);
      input { flex: 1; border: 0; background: none; outline: none; color: var(--dc-text); font-size: var(--dc-text-lg); } }
    .shut { display: grid; place-items: center; width: 44px; height: 44px; margin: -8px -10px -8px 0; flex: none; border-radius: 50%;
      border: 1px solid var(--dc-border-strong); background: var(--dc-surface-2); color: var(--dc-text-muted); cursor: pointer;
      transition: color var(--dc-dur-fast), transform var(--dc-dur-fast) var(--dc-ease-out);
      &:hover { color: var(--dc-text); transform: rotate(90deg); } }
    @media (prefers-reduced-motion: reduce) { .shut:hover { transform: none; } }
    ul { list-style: none; margin: 0; padding: 8px; max-height: 50vh; overflow-y: auto; }
    li { display: flex; align-items: center; gap: 12px; padding: 10px 12px; border-radius: var(--dc-radius-sm); cursor: pointer;
      transition: background var(--dc-dur-fast); }
    li.on { background: linear-gradient(90deg, color-mix(in oklab, var(--dc-brand) 16%, transparent), transparent); }
    .text { display: flex; flex-direction: column; flex: 1; min-width: 0; small { color: var(--dc-text-faint); font-size: var(--dc-text-xs); } }
    .group { font-size: 0.7rem; font-weight: 800; letter-spacing: 0.08em; text-transform: uppercase; color: var(--dc-text-faint); }
    .go { opacity: 0; transform: translateX(-4px); transition: all var(--dc-dur); }
    li.on .go { opacity: 1; transform: none; color: var(--dc-brand-2); }
    .none { justify-content: center; color: var(--dc-text-faint); cursor: default; }
    footer { display: flex; gap: 18px; padding: 10px 18px; border-top: 1px solid var(--dc-border); font-size: var(--dc-text-xs); color: var(--dc-text-faint); }
    kbd { display: inline-grid; place-items: center; min-width: 22px; height: 22px; padding: 0 6px; margin-right: 4px; border-radius: 6px;
      border: 1px solid var(--dc-border-strong); background: var(--dc-surface-2); font: 700 0.7rem var(--dc-font-sans); color: var(--dc-text-muted); }
    @keyframes f { from { opacity: 0; } }
    @keyframes pop { from { opacity: 0; transform: translateY(-10px) scale(0.98); } }
  `,
})
export class CommandPaletteComponent {
  readonly open = input(false);
  readonly items = input.required<NavItem[]>();
  readonly closed = output<void>();

  private readonly router = inject(Router);
  private readonly dlg = viewChild.required<ElementRef<HTMLDialogElement>>('dlg');
  private readonly q = viewChild.required<ElementRef<HTMLInputElement>>('q');
  protected readonly query = signal('');
  protected readonly active = signal(0);
  protected readonly results = computed(() => {
    const q = this.query().trim().toLowerCase();
    return this.items().filter((i) => !q || `${i.label} ${i.hint} ${i.group}`.toLowerCase().includes(q));
  });

  constructor() {
    effect(() => {
      const d = this.dlg().nativeElement;
      if (this.open() && !d.open) {
        this.query.set('');
        this.active.set(0);
        d.showModal();
        queueMicrotask(() => this.q().nativeElement.focus());
      }
      if (!this.open() && d.open) d.close();
    });
  }

  protected key(e: KeyboardEvent) {
    const n = this.results().length;
    if (e.key === 'ArrowDown') { e.preventDefault(); this.active.set((this.active() + 1) % Math.max(n, 1)); }
    if (e.key === 'ArrowUp') { e.preventDefault(); this.active.set((this.active() - 1 + n) % Math.max(n, 1)); }
    if (e.key === 'Enter') { e.preventDefault(); const item = this.results()[this.active()]; if (item) this.go(item); }
  }

  protected go(item: NavItem) {
    this.closed.emit();
    void this.router.navigateByUrl(item.path);
  }

}
