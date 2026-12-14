import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { tttMove, tttWinner, type Mark } from './games-logic';

/** Pass the phone around the table, or play the phone. */
@Component({
  selector: 'dc-tictactoe',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="mode" role="radiogroup" aria-label="Who plays">
      <button type="button" role="radio" [attr.aria-checked]="vsPhone()" [class.on]="vsPhone()" (click)="setMode(true)">vs Phone</button>
      <button type="button" role="radio" [attr.aria-checked]="!vsPhone()" [class.on]="!vsPhone()" (click)="setMode(false)">2 players</button>
    </div>
    <div class="score" aria-live="polite">
      <span class="x">{{ vsPhone() ? 'You' : 'X' }} <b>{{ wins().X }}</b></span>
      <span>Draws <b>{{ wins().draw }}</b></span>
      <span class="o">{{ vsPhone() ? 'Phone' : 'O' }} <b>{{ wins().O }}</b></span>
    </div>
    <p class="turn" role="status">{{ status() }}</p>
    <div class="grid" role="grid" aria-label="Tic-tac-toe board">
      @for (c of board(); track $index; let i = $index) {
        <button type="button" class="cell" [class.win]="line()?.includes(i)" [attr.data-m]="c"
                [disabled]="!!c || !!result() || thinking()" (click)="play(i)"
                [attr.aria-label]="'Square ' + (i + 1) + (c ? ', ' + c : ', empty')">{{ c ?? '' }}</button>
      }
    </div>
    @if (result()) { <button type="button" class="again" (click)="newRound()">Next round</button> }
  `,
  styles: `
    :host { display: flex; flex-direction: column; align-items: center; gap: 12px; }
    .mode { display: inline-flex; gap: 4px; padding: 4px; border-radius: 999px; border: 1px solid var(--dc-border); background: var(--dc-surface);
      button { min-height: 40px; padding: 0 16px; border: 0; border-radius: 999px; background: none; color: var(--dc-text-muted); font-weight: 800; cursor: pointer;
        &.on { background: var(--dc-text); color: var(--dc-bg); } } }
    .score { display: flex; gap: 20px; font-size: var(--dc-text-sm); color: var(--dc-text-muted);
      b { color: var(--dc-text); } .x b { color: var(--dc-brand-2); } .o b { color: var(--dc-info); } }
    .turn { font-weight: 800; min-height: 1.4em; }
    .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; width: min(100%, 320px); }
    .cell { aspect-ratio: 1; min-height: 64px; border-radius: 16px; border: 1px solid var(--dc-border-strong); background: var(--dc-surface);
      font: 800 2.6rem var(--dc-font-display); color: var(--dc-text); cursor: pointer;
      &[data-m='X'] { color: var(--dc-brand-2); } &[data-m='O'] { color: var(--dc-info); }
      &.win { background: color-mix(in oklab, var(--dc-success) 18%, var(--dc-surface)); border-color: var(--dc-success); }
      &:disabled { cursor: default; } &:focus-visible { outline: 2px solid var(--dc-brand); outline-offset: 2px; } }
    .again { min-height: 44px; padding: 0 22px; border: 0; border-radius: 999px; font-weight: 800; cursor: pointer;
      background: var(--dc-gradient); color: var(--dc-brand-ink); }
  `,
})
export class TicTacToeComponent {
  protected readonly board = signal<Mark[]>(Array(9).fill(null));
  protected readonly vsPhone = signal(true);
  protected readonly turn = signal<'X' | 'O'>('X');
  protected readonly thinking = signal(false);
  protected readonly wins = signal({ X: 0, O: 0, draw: 0 });
  /** Who starts alternates between rounds. */
  private starter: 'X' | 'O' = 'X';
  private timer: ReturnType<typeof setTimeout> | undefined;

  private readonly outcome = computed(() => tttWinner(this.board()));
  protected readonly result = computed(() => this.outcome().winner);
  protected readonly line = computed(() => this.outcome().line);
  protected readonly status = computed(() => {
    const r = this.result();
    const phone = this.vsPhone();
    if (r === 'draw') return "It's a draw";
    if (r) return phone ? (r === 'X' ? 'You win! 🎉' : 'The phone wins') : `${r} wins! 🎉`;
    if (this.thinking()) return 'Phone is thinking…';
    return phone ? (this.turn() === 'X' ? 'Your turn' : 'Phone’s turn') : `${this.turn()} to play`;
  });

  constructor() {
    inject(DestroyRef).onDestroy(() => clearTimeout(this.timer));
  }

  protected setMode(vsPhone: boolean) {
    this.vsPhone.set(vsPhone);
    this.wins.set({ X: 0, O: 0, draw: 0 });
    this.starter = 'X';
    this.newRound();
  }

  protected play(i: number) {
    if (this.board()[i] || this.result() || this.thinking()) return;
    if (this.vsPhone() && this.turn() === 'O') return;
    this.place(i);
    if (this.vsPhone() && !this.result()) this.phoneMove();
  }

  protected newRound() {
    clearTimeout(this.timer);
    this.thinking.set(false);
    this.board.set(Array(9).fill(null));
    this.turn.set(this.starter);
    this.starter = this.starter === 'X' ? 'O' : 'X';
    if (this.vsPhone() && this.turn() === 'O') this.phoneMove();
  }

  private place(i: number) {
    this.board.update((b) => b.map((c, j) => (j === i ? this.turn() : c)));
    const r = this.result();
    if (r) this.wins.update((w) => ({ ...w, [r]: w[r] + 1 }));
    else this.turn.set(this.turn() === 'X' ? 'O' : 'X');
  }

  private phoneMove() {
    this.thinking.set(true);
    this.timer = setTimeout(() => {
      this.thinking.set(false);
      const i = tttMove(this.board(), 'O');
      if (i >= 0) this.place(i);
    }, 450);
  }
}
