import {
  ChangeDetectionStrategy, Component, ElementRef, afterNextRender, effect, input, output, signal, untracked, viewChild,
} from '@angular/core';
import { IconComponent } from '@dinecore/ui';
import { safeStorage } from '@dinecore/web-core';
import { MemoryGameComponent } from './memory-game.component';
import { CatchGameComponent } from './catch-game.component';
import { TicTacToeComponent } from './tictactoe.component';

type Game = 'memory' | 'catch' | 'ttt';
const LAST_KEY = 'dc.games.last';
const GAMES: { id: Game; name: string; emoji: string; hint: string }[] = [
  { id: 'memory', name: 'Menu memory', emoji: '🃏', hint: 'Find the matching dishes' },
  { id: 'catch', name: 'Catch', emoji: '🍲', hint: 'Catch veg, dodge chillies' },
  { id: 'ttt', name: 'Tic-tac-toe', emoji: '⭕', hint: 'Play the phone or a friend' },
];

/**
 * "Play while you wait": a full-screen layer over the menu (native <dialog>,
 * so focus stays inside and Esc closes it). Loaded only when first opened.
 */
@Component({
  selector: 'dc-games',
  imports: [IconComponent, MemoryGameComponent, CatchGameComponent, TicTacToeComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dialog #dlg aria-label="Games" (cancel)="$event.preventDefault(); closed.emit()">
      <div class="wrap">
        <header class="top">
          <div class="title"><span class="ico" aria-hidden="true"><dc-icon name="game" [size]="18" /></span>
            <div><h2>Play while you wait</h2><p>{{ tableLabel() }}</p></div></div>
          <button type="button" class="close" aria-label="Close games" (click)="closed.emit()"><dc-icon name="close" [size]="18" /></button>
        </header>

        @if (banner(); as b) {
          <div class="ready" role="alert">
            <span aria-hidden="true">🍽️</span><strong>{{ b }}</strong>
            <button type="button" (click)="closed.emit()">Back to table</button>
            <button type="button" class="x" aria-label="Keep playing" (click)="banner.set(null)"><dc-icon name="close" [size]="14" /></button>
          </div>
        }

        <nav class="pick" role="tablist" aria-label="Choose a game">
          @for (g of games; track g.id) {
            <button type="button" role="tab" [attr.aria-selected]="game() === g.id" [class.on]="game() === g.id" (click)="choose(g.id)">
              <span class="e" aria-hidden="true">{{ g.emoji }}</span><span class="n">{{ g.name }}</span><span class="h">{{ g.hint }}</span>
            </button>
          }
        </nav>

        <main class="play" role="tabpanel" [attr.aria-label]="current().name">
          @switch (game()) {
            @case ('memory') { <dc-memory-game [dishes]="dishes()" /> }
            @case ('catch') { <dc-catch-game [paused]="!!banner()" /> }
            @case ('ttt') { <dc-tictactoe /> }
          }
        </main>

        <footer class="foot">
          <button type="button" (click)="closed.emit()"><dc-icon name="soup" [size]="16" />Order more</button>
          <button type="button" (click)="showOrders.emit()"><dc-icon name="orders" [size]="16" />My orders</button>
        </footer>
      </div>
    </dialog>
  `,
  styles: `
    dialog { width: 100%; max-width: 100%; height: 100dvh; max-height: 100dvh; margin: 0; padding: 0; border: 0;
      background: var(--dc-bg); color: var(--dc-text); }
    dialog::backdrop { background: var(--dc-bg); }
    .wrap { display: flex; flex-direction: column; gap: 12px; min-height: 100%; width: min(100%, 640px); margin: 0 auto;
      padding: max(14px, env(safe-area-inset-top)) 16px max(14px, env(safe-area-inset-bottom)); }
    .top { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
    .title { display: flex; align-items: center; gap: 10px; h2 { font-size: var(--dc-text-lg); } p { font-size: var(--dc-text-xs); color: var(--dc-text-faint); } }
    .ico { display: grid; place-items: center; width: 38px; height: 38px; border-radius: 12px; color: var(--dc-brand-2);
      background: color-mix(in oklab, var(--dc-brand) 18%, transparent); }
    .close { display: grid; place-items: center; width: 44px; height: 44px; border-radius: 50%; border: 1px solid var(--dc-border);
      background: var(--dc-surface); color: var(--dc-text); cursor: pointer; }
    .ready { display: flex; align-items: center; gap: 10px; padding: 10px 12px; border-radius: 14px;
      border: 1px solid color-mix(in oklab, var(--dc-success) 55%, transparent); background: color-mix(in oklab, var(--dc-success) 14%, var(--dc-surface));
      animation: pop 0.35s var(--dc-ease-out);
      strong { flex: 1; font-size: var(--dc-text-sm); }
      button { min-height: 40px; padding: 0 12px; border-radius: 999px; border: 0; font-weight: 800; cursor: pointer; background: var(--dc-success); color: var(--dc-bg); }
      .x { width: 40px; padding: 0; display: grid; place-items: center; background: none; color: var(--dc-text-muted); } }
    @keyframes pop { from { transform: translateY(-6px); opacity: 0; } }
    .pick { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px;
      button { display: flex; flex-direction: column; align-items: center; gap: 2px; min-height: 76px; padding: 8px 6px; cursor: pointer;
        border-radius: 16px; border: 1px solid var(--dc-border); background: var(--dc-surface); color: var(--dc-text-muted); text-align: center;
        &.on { color: var(--dc-text); border-color: color-mix(in oklab, var(--dc-brand) 60%, transparent);
          background: color-mix(in oklab, var(--dc-brand) 12%, var(--dc-surface)); } }
      .e { font-size: 1.5rem; } .n { font-weight: 800; font-size: var(--dc-text-sm); }
      .h { font-size: 0.7rem; color: var(--dc-text-faint); }
      @media (max-width: 380px) { .h { display: none; } } }
    .play { flex: 1; padding: 6px 0; }
    .foot { display: grid; grid-template-columns: 1fr 1fr; gap: 8px;
      button { display: inline-flex; align-items: center; justify-content: center; gap: 8px; min-height: 48px; border-radius: 999px; cursor: pointer;
        border: 1px solid var(--dc-border-strong); background: var(--dc-surface); color: var(--dc-text); font-weight: 800; } }
    @media (prefers-reduced-motion: reduce) { .ready { animation: none; } }
  `,
})
export class GamesComponent {
  readonly dishes = input<{ id: string; name: string; imageUrl: string | null }[]>([]);
  readonly tableLabel = input('');
  /** How many of the guest's orders are ready: when it goes up, we say so. */
  readonly readyCount = input(0);
  readonly closed = output<void>();
  readonly showOrders = output<void>();

  protected readonly games = GAMES;
  protected readonly game = signal<Game>((safeStorage.get(LAST_KEY) as Game) || 'memory');
  protected readonly current = () => GAMES.find((g) => g.id === this.game()) ?? GAMES[0];
  protected readonly banner = signal<string | null>(null);
  private readonly dlg = viewChild.required<ElementRef<HTMLDialogElement>>('dlg');

  constructor() {
    if (!GAMES.some((g) => g.id === this.game())) this.game.set('memory');
    afterNextRender(() => this.dlg().nativeElement.showModal());
    let seen: number | null = null;
    effect(() => {
      const n = this.readyCount();
      untracked(() => {
        if (seen !== null && n > seen) this.banner.set(n > 1 ? 'Your food is ready — it’s on its way!' : 'Your order is ready — it’s on its way!');
        seen = n;
      });
    });
  }

  protected choose(g: Game) {
    this.game.set(g);
    safeStorage.set(LAST_KEY, g);
  }
}
