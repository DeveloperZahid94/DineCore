import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, input, signal } from '@angular/core';
import { memoryDeck, memoryDone, memoryFlip, memoryHide, type MemoryCard } from './games-logic';

const BEST_KEY = 'dc.games.memory.best';

/** Flip cards to find pairs — the faces are the restaurant's own dishes. */
@Component({
  selector: 'dc-memory-game',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="stats" aria-live="polite">
      <span><b>{{ moves() }}</b> moves</span>
      <span><b>{{ pairsFound() }}</b>/{{ deck().length / 2 }} pairs</span>
      @if (best()) { <span>Best <b>{{ best() }}</b></span> }
    </div>
    <div class="board" role="grid" aria-label="Memory cards">
      @for (c of deck(); track c.id) {
        <button type="button" class="card" [class.open]="c.open || c.matched" [class.matched]="c.matched"
                (click)="flip(c)" [disabled]="c.matched"
                [attr.aria-label]="c.open || c.matched ? c.face.label : 'Hidden card'">
          <span class="inner">
            <span class="back" aria-hidden="true">?</span>
            <span class="front" aria-hidden="true">
              @if (c.face.image) { <img [src]="c.face.image" alt="" loading="lazy" /> } @else { <span class="emoji">{{ c.face.emoji }}</span> }
            </span>
          </span>
        </button>
      }
    </div>
    @if (done()) {
      <div class="win" role="status">
        <strong>All pairs found in {{ moves() }} moves!</strong>
        @if (newBest()) { <span>New best score</span> }
        <button type="button" class="again" (click)="reset()">Play again</button>
      </div>
    }
  `,
  styles: `
    :host { display: flex; flex-direction: column; gap: 14px; }
    .stats { display: flex; justify-content: center; gap: 18px; font-size: var(--dc-text-sm); color: var(--dc-text-muted); b { color: var(--dc-text); } }
    .board { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; width: min(100%, 460px); margin: 0 auto; }
    @media (max-width: 420px) { .board { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
    .card { aspect-ratio: 1; padding: 0; border: 0; background: none; cursor: pointer; perspective: 600px; min-height: 64px; }
    .inner { position: relative; display: block; width: 100%; height: 100%; transform-style: preserve-3d; transition: transform 0.35s var(--dc-ease-out); }
    .card.open .inner { transform: rotateY(180deg); }
    .back, .front { position: absolute; inset: 0; display: grid; place-items: center; border-radius: 14px; backface-visibility: hidden; overflow: hidden; }
    .back { font: 800 1.6rem var(--dc-font-display); color: var(--dc-brand-2);
      background: linear-gradient(145deg, color-mix(in oklab, var(--dc-brand) 30%, var(--dc-surface-2)), var(--dc-surface-2));
      border: 1px solid color-mix(in oklab, var(--dc-brand) 35%, var(--dc-border)); }
    .front { transform: rotateY(180deg); background: var(--dc-surface); border: 1px solid var(--dc-border-strong);
      img { width: 100%; height: 100%; object-fit: cover; } .emoji { font-size: 2.2rem; } }
    .card.matched .front { border-color: var(--dc-success); box-shadow: 0 0 0 2px color-mix(in oklab, var(--dc-success) 40%, transparent); }
    .card:focus-visible { outline: 2px solid var(--dc-brand); outline-offset: 3px; border-radius: 14px; }
    .win { display: flex; flex-direction: column; align-items: center; gap: 6px; text-align: center;
      span { color: var(--dc-success); font-weight: 800; font-size: var(--dc-text-sm); } }
    .again { min-height: 44px; padding: 0 22px; border: 0; border-radius: 999px; font-weight: 800; cursor: pointer;
      background: var(--dc-gradient); color: var(--dc-brand-ink); }
    @media (prefers-reduced-motion: reduce) { .inner { transition: none; } }
  `,
})
export class MemoryGameComponent {
  readonly dishes = input<{ id: string; name: string; imageUrl: string | null }[]>([]);

  protected readonly deck = signal<MemoryCard[]>([]);
  protected readonly moves = signal(0);
  protected readonly best = signal(Number(localStorage.getItem(BEST_KEY)) || 0);
  protected readonly newBest = signal(false);
  protected readonly pairsFound = computed(() => this.deck().filter((c) => c.matched).length / 2);
  protected readonly done = computed(() => memoryDone(this.deck()));
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    queueMicrotask(() => this.reset());
    inject(DestroyRef).onDestroy(() => clearTimeout(this.timer));
  }

  reset() {
    clearTimeout(this.timer);
    this.deck.set(memoryDeck(this.dishes()));
    this.moves.set(0);
    this.newBest.set(false);
  }

  protected flip(c: MemoryCard) {
    const r = memoryFlip(this.deck(), c.id);
    if (!r.turned) return;
    this.deck.set(r.deck);
    if (r.matched || r.mismatch) this.moves.update((m) => m + 1);
    if (r.mismatch) this.timer = setTimeout(() => this.deck.set(memoryHide(this.deck())), 850);
    if (memoryDone(r.deck)) {
      const best = this.best();
      if (!best || this.moves() < best) {
        this.best.set(this.moves());
        this.newBest.set(!!best);
        localStorage.setItem(BEST_KEY, String(this.moves()));
      }
    }
  }
}
