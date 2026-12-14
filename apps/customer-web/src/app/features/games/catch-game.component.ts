import {
  ChangeDetectionStrategy, Component, DestroyRef, ElementRef, afterNextRender, effect, inject, input, signal, untracked, viewChild,
} from '@angular/core';
import { BAD_FOOD, GOOD_FOOD, catchPace, caught, type Faller } from './games-logic';

const BEST_KEY = 'dc.games.catch.best';
type State = 'ready' | 'playing' | 'paused' | 'over';

/** Move the pot to catch falling ingredients; three chillies and the round is over. */
@Component({
  selector: 'dc-catch-game',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(document:visibilitychange)': 'onHidden()' },
  template: `
    <div class="stats" aria-live="polite">
      <span>Score <b>{{ score() }}</b></span>
      <span class="lives" [attr.aria-label]="lives() + ' lives left'">@for (i of [0, 1, 2]; track i) { <i [class.lost]="i >= lives()">❤</i> }</span>
      <span>Best <b>{{ best() }}</b></span>
    </div>
    <div class="stage" #stage>
      <canvas #canvas tabindex="0" aria-label="Catch the ingredients. Drag, or use the arrow keys, to move the pot."
              (pointerdown)="point($event)" (pointermove)="point($event)" (keydown)="key($event)"></canvas>
      @if (state() !== 'playing') {
        <div class="overlay">
          @switch (state()) {
            @case ('ready') {
              <p><strong>Catch the vegetables</strong><br />Dodge the chillies 🌶️ — three and you're out.</p>
              <button type="button" class="go" (click)="start()">Start</button>
            }
            @case ('paused') {
              <p><strong>Paused</strong></p>
              <button type="button" class="go" (click)="resume()">Carry on</button>
            }
            @case ('over') {
              <p><strong>{{ score() }} caught!</strong>@if (newBest()) { <br /><span class="nb">New best score</span> }</p>
              <button type="button" class="go" (click)="start()">Play again</button>
            }
          }
        </div>
      }
    </div>
  `,
  styles: `
    :host { display: flex; flex-direction: column; gap: 10px; }
    .stats { display: flex; justify-content: center; gap: 18px; font-size: var(--dc-text-sm); color: var(--dc-text-muted); b { color: var(--dc-text); } }
    .lives i { font-style: normal; color: var(--dc-danger); margin: 0 1px; &.lost { opacity: 0.2; } }
    .stage { position: relative; width: min(100%, 520px); height: min(50dvh, 480px); margin: 0 auto; border-radius: 18px; overflow: hidden;
      border: 1px solid var(--dc-border); background:
        radial-gradient(120% 70% at 50% 0%, color-mix(in oklab, var(--dc-brand) 14%, transparent), transparent 70%), var(--dc-surface); }
    canvas { color: var(--dc-text); display: block; width: 100%; height: 100%; touch-action: none; cursor: grab; outline: none; }
    canvas:focus-visible { box-shadow: inset 0 0 0 2px var(--dc-brand); }
    .overlay { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 14px;
      padding: 20px; text-align: center; background: rgb(0 0 0 / 0.45); backdrop-filter: blur(3px);
      strong { font-size: var(--dc-text-lg); } .nb { color: var(--dc-success); font-weight: 800; } }
    .go { min-height: 48px; padding: 0 28px; border: 0; border-radius: 999px; font-weight: 800; cursor: pointer;
      background: var(--dc-gradient); color: var(--dc-brand-ink); }
  `,
})
export class CatchGameComponent {
  /** Set by the parent, e.g. when the guest's order becomes ready. */
  readonly paused = input(false);

  protected readonly state = signal<State>('ready');
  protected readonly score = signal(0);
  protected readonly lives = signal(3);
  protected readonly best = signal(Number(localStorage.getItem(BEST_KEY)) || 0);
  protected readonly newBest = signal(false);

  private readonly canvas = viewChild.required<ElementRef<HTMLCanvasElement>>('canvas');
  private readonly stage = viewChild.required<ElementRef<HTMLDivElement>>('stage');
  private ctx: CanvasRenderingContext2D | null = null;
  private w = 0;
  private h = 0;
  private potX = 0;
  private keyDir = 0;
  private items: Faller[] = [];
  private flash = 0;
  private sinceSpawn = 0;
  private last = 0;
  private raf = 0;
  /** Design-token colours read from CSS (the canvas cannot use var()). */
  private colors = { text: 'white', danger: 'red', floor: 'gray' };
  private readonly slow = matchMedia('(prefers-reduced-motion: reduce)').matches;

  constructor() {
    afterNextRender(() => {
      this.ctx = this.canvas().nativeElement.getContext('2d');
      this.resize();
      this.draw();
    });
    const ro = new ResizeObserver(() => {
      this.resize();
      this.draw();
    });
    afterNextRender(() => ro.observe(this.stage().nativeElement));
    effect(() => {
      if (this.paused()) untracked(() => this.pause());
    });
    inject(DestroyRef).onDestroy(() => {
      cancelAnimationFrame(this.raf);
      ro.disconnect();
    });
  }

  private resize() {
    const el = this.canvas().nativeElement;
    const r = el.getBoundingClientRect();
    if (!r.width) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.w = r.width;
    this.h = r.height;
    el.width = Math.round(r.width * dpr);
    el.height = Math.round(r.height * dpr);
    this.ctx?.setTransform(dpr, 0, 0, dpr, 0, 0);
    const cs = getComputedStyle(el);
    this.colors = {
      text: cs.color,
      danger: cs.getPropertyValue('--dc-danger').trim() || this.colors.danger,
      floor: cs.getPropertyValue('--dc-border-strong').trim() || this.colors.floor,
    };
    if (!this.potX) this.potX = this.w / 2;
    this.potX = Math.min(Math.max(this.potX, this.potW() / 2), this.w - this.potW() / 2);
  }

  private potW() {
    return Math.max(70, Math.min(110, this.w * 0.2));
  }

  protected start() {
    this.items = [];
    this.score.set(0);
    this.lives.set(3);
    this.newBest.set(false);
    this.sinceSpawn = 0;
    this.potX = this.w / 2;
    this.state.set('playing');
    this.loop();
    this.canvas().nativeElement.focus();
  }

  protected resume() {
    this.state.set('playing');
    this.loop();
    this.canvas().nativeElement.focus();
  }

  pause() {
    if (this.state() !== 'playing') return;
    cancelAnimationFrame(this.raf);
    this.state.set('paused');
  }

  protected onHidden() {
    if (document.hidden) this.pause();
  }

  protected point(e: PointerEvent) {
    // Touch drags; a mouse steers by hovering.
    if (this.state() !== 'playing') return;
    const r = this.canvas().nativeElement.getBoundingClientRect();
    this.potX = Math.min(Math.max(e.clientX - r.left, this.potW() / 2), this.w - this.potW() / 2);
  }

  protected key(e: KeyboardEvent) {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      this.keyDir = e.key === 'ArrowLeft' ? -1 : 1;
      const stop = () => {
        this.keyDir = 0;
        removeEventListener('keyup', stop);
      };
      addEventListener('keyup', stop);
    } else if ((e.key === ' ' || e.key === 'Enter') && this.state() !== 'playing') {
      e.preventDefault();
      if (this.state() === 'paused') this.resume();
      else this.start();
    } else if (e.key === 'Escape' || e.key === 'p') this.pause();
  }

  private loop() {
    this.last = performance.now();
    const tick = (now: number) => {
      const dt = Math.min((now - this.last) / 1000, 0.05);
      this.last = now;
      this.step(dt);
      this.draw();
      if (this.state() === 'playing') this.raf = requestAnimationFrame(tick);
    };
    cancelAnimationFrame(this.raf);
    this.raf = requestAnimationFrame(tick);
  }

  private step(dt: number) {
    const pace = catchPace(this.score());
    const factor = this.slow ? 0.8 : 1;
    if (this.keyDir) {
      this.potX = Math.min(Math.max(this.potX + this.keyDir * 420 * dt, this.potW() / 2), this.w - this.potW() / 2);
    }
    this.sinceSpawn += dt * 1000;
    if (this.sinceSpawn >= pace.gapMs) {
      this.sinceSpawn = 0;
      const size = Math.max(30, Math.min(42, this.w * 0.08));
      const bad = Math.random() < pace.badChance;
      this.items.push({
        x: size / 2 + Math.random() * (this.w - size), y: -size, size, bad,
        speed: pace.speed * factor * (0.85 + Math.random() * 0.3),
        emoji: bad ? BAD_FOOD : GOOD_FOOD[Math.floor(Math.random() * GOOD_FOOD.length)],
      });
    }
    const potY = this.h - 64;
    const keep: Faller[] = [];
    for (const f of this.items) {
      f.y += f.speed * dt;
      if (caught(f, this.potX, potY, this.potW())) {
        if (f.bad) {
          this.lives.update((l) => l - 1);
          this.flash = 0.35;
          navigator.vibrate?.(80);
        } else this.score.update((s) => s + 1);
        continue;
      }
      if (f.y - f.size < this.h) keep.push(f);
    }
    this.items = keep;
    this.flash = Math.max(0, this.flash - dt);
    if (this.lives() <= 0) this.gameOver();
  }

  private gameOver() {
    cancelAnimationFrame(this.raf);
    this.state.set('over');
    if (this.score() > this.best()) {
      this.newBest.set(this.best() > 0);
      this.best.set(this.score());
      localStorage.setItem(BEST_KEY, String(this.score()));
    }
  }

  private draw() {
    const c = this.ctx;
    if (!c || !this.w) return;
    c.clearRect(0, 0, this.w, this.h);
    if (this.flash > 0) {
      c.globalAlpha = this.flash;
      c.fillStyle = this.colors.danger;
      c.fillRect(0, 0, this.w, this.h);
    }
    // Emoji are drawn fully opaque (fill colour/alpha would tint them).
    c.globalAlpha = 1;
    c.fillStyle = this.colors.text;
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    for (const f of this.items) {
      c.font = `${f.size}px system-ui, "Apple Color Emoji", "Segoe UI Emoji", sans-serif`;
      c.fillText(f.emoji, f.x, f.y);
    }
    // The pot.
    const pw = this.potW();
    c.font = `${pw * 0.62}px system-ui, "Apple Color Emoji", "Segoe UI Emoji", sans-serif`;
    c.fillText('🍲', this.potX, this.h - 40);
    c.fillStyle = this.colors.floor;
    c.fillRect(0, this.h - 6, this.w, 6);
  }
}
