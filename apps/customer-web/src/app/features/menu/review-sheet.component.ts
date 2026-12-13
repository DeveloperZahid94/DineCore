import { ChangeDetectionStrategy, Component, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { REVIEW_TAGS, REVIEW_TAG_LABEL, type ReviewTag } from '@dinecore/contracts';
import { IconComponent, SheetComponent } from '@dinecore/ui';
import { errorMessage } from '@dinecore/web-core';
import { GuestStore } from '../../state/guest.store';

const MOOD = ['', 'Not good', 'Could be better', 'It was okay', 'Really good', 'Loved it!'];
const EMOJI = ['', '😞', '😕', '🙂', '😋', '🤩'];

/** "How was your visit?" — stars, quick food/service scores, tap-on tags and an optional comment. */
@Component({
  selector: 'dc-review-sheet',
  imports: [SheetComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dc-sheet [open]="open()" label="Rate your visit" (closed)="closed.emit()">
      @if (sent()) {
        <section class="done" aria-live="polite">
          <span class="big-emoji" aria-hidden="true">{{ rating() >= 4 ? '💛' : '🙏' }}</span>
          <h2>Thank you!</h2>
          <p>{{ rating() >= 4 ? 'We’re so glad you enjoyed it. See you again soon!' : 'Thanks for telling us. The manager will read this and we’ll do better.' }}</p>
          <button type="button" class="cta" (click)="closed.emit()">Done</button>
        </section>
      } @else {
        <section class="form">
          <header>
            <h2>How was your visit?</h2>
            <p>{{ restaurant() }} would love to know. It takes 10 seconds.</p>
          </header>

          <div class="mood" aria-hidden="true">
            <span class="emoji" [class.pop]="rating() > 0">{{ EMOJI[rating()] || '⭐' }}</span>
            <span class="word">{{ MOOD[rating()] || 'Tap the stars' }}</span>
          </div>
          <div class="stars big" role="radiogroup" aria-label="Overall rating">
            @for (n of five; track n) {
              <button type="button" role="radio" [attr.aria-checked]="rating() === n" [attr.aria-label]="n + (n === 1 ? ' star' : ' stars')"
                      [class.on]="n <= (hover() || rating())" (click)="setRating(n)" (pointerenter)="hover.set(n)" (pointerleave)="hover.set(0)">
                <dc-icon name="star" [size]="38" [filled]="n <= (hover() || rating())" />
              </button>
            }
          </div>

          @if (rating() > 0) {
            <div class="more">
              <div class="sub">
                <span>Food</span>
                <div class="stars small" role="radiogroup" aria-label="Food rating">
                  @for (n of five; track n) {
                    <button type="button" role="radio" [attr.aria-checked]="food() === n" [attr.aria-label]="'Food ' + n + ' stars'" [class.on]="n <= food()" (click)="food.set(n)">
                      <dc-icon name="star" [size]="22" [filled]="n <= food()" /></button>
                  }
                </div>
              </div>
              <div class="sub">
                <span>Service</span>
                <div class="stars small" role="radiogroup" aria-label="Service rating">
                  @for (n of five; track n) {
                    <button type="button" role="radio" [attr.aria-checked]="service() === n" [attr.aria-label]="'Service ' + n + ' stars'" [class.on]="n <= service()" (click)="service.set(n)">
                      <dc-icon name="star" [size]="22" [filled]="n <= service()" /></button>
                  }
                </div>
              </div>

              <p class="q">{{ rating() >= 4 ? 'What did you like?' : 'What could we do better?' }}</p>
              <div class="tags" role="group" aria-label="Quick tags">
                @for (t of tagChoices(); track t) {
                  <button type="button" class="tag" [class.on]="tags().has(t)" [attr.aria-pressed]="tags().has(t)" (click)="toggleTag(t)">{{ label[t] }}</button>
                }
              </div>

              <label class="comment"><span>Anything else? <small>(optional)</small></span>
                <textarea rows="3" maxlength="500" [value]="comment()" (input)="comment.set($any($event.target).value)"
                          [placeholder]="rating() >= 4 ? 'Your favourite dish, a shout-out to your waiter…' : 'Tell us what went wrong…'"></textarea>
              </label>
              @if (error()) { <p class="err" role="alert">{{ error() }}</p> }
              <button type="button" class="cta" [disabled]="busy()" (click)="submit()">{{ busy() ? 'Sending…' : guest.session()?.review ? 'Update my rating' : 'Send rating' }}</button>
            </div>
          }
          <button type="button" class="later" (click)="closed.emit()">Maybe later</button>
        </section>
      }
    </dc-sheet>
  `,
  styles: `
    .form, .done { display: flex; flex-direction: column; align-items: center; gap: 14px; padding: 8px 20px 24px; text-align: center; }
    header h2, .done h2 { font: 600 var(--dc-text-2xl) var(--dc-font-display); margin: 0; }
    header p, .done p { color: var(--dc-text-muted); margin: 4px 0 0; }
    .mood { display: flex; flex-direction: column; align-items: center; gap: 2px; min-height: 84px; }
    .emoji { font-size: 3rem; line-height: 1.1; transition: transform var(--dc-dur) var(--dc-ease-spring); }
    .emoji.pop { animation: pop 420ms var(--dc-ease-spring); }
    .word { font-weight: 800; color: var(--dc-brand-2); }
    .stars { display: flex; justify-content: center; gap: 6px; }
    .stars button { display: grid; place-items: center; border: 0; background: none; color: var(--dc-surface-3); cursor: pointer;
      transition: color var(--dc-dur-fast), transform var(--dc-dur-fast) var(--dc-ease-spring); }
    .stars.big button { width: 52px; height: 52px; }
    .stars.small button { width: 40px; height: 44px; }
    .stars button.on { color: var(--dc-warning); filter: drop-shadow(0 0 10px color-mix(in oklab, var(--dc-warning) 60%, transparent)); }
    .stars button:active { transform: scale(0.88); }
    .more { display: flex; flex-direction: column; align-items: stretch; gap: 12px; width: 100%; animation: rise var(--dc-dur-slow) var(--dc-ease-out); }
    .sub { display: flex; align-items: center; justify-content: space-between; padding: 4px 12px; border-radius: 14px; background: var(--dc-surface);
      span { font-weight: 800; } }
    .q { font-weight: 800; margin: 6px 0 0; text-align: left; }
    .tags { display: flex; flex-wrap: wrap; gap: 8px; }
    .tag { min-height: 44px; padding: 0 14px; border-radius: 999px; border: 1px solid var(--dc-border); background: var(--dc-glass);
      color: var(--dc-text-muted); font-weight: 700; cursor: pointer; transition: all var(--dc-dur-fast); }
    .tag.on { color: var(--dc-brand-ink); background: var(--dc-brand); border-color: transparent; }
    .comment { display: flex; flex-direction: column; gap: 6px; text-align: left; font-weight: 800; font-size: var(--dc-text-sm);
      small { color: var(--dc-text-faint); font-weight: 600; }
      textarea { padding: 12px 14px; border-radius: 14px; border: 1px solid var(--dc-border); background: var(--dc-surface); color: var(--dc-text); font: inherit; font-weight: 500; resize: vertical; } }
    .err { color: var(--dc-danger); }
    .cta { width: 100%; min-height: 52px; border: 0; border-radius: 999px; font-weight: 800; font-size: 1rem; background: var(--dc-gradient); color: var(--dc-brand-ink); cursor: pointer; }
    .cta:disabled { opacity: 0.6; }
    .later { min-height: 44px; border: 0; background: none; color: var(--dc-text-faint); font-weight: 700; text-decoration: underline; cursor: pointer; }
    .big-emoji { font-size: 3.4rem; animation: pop 500ms var(--dc-ease-spring); }
    @keyframes pop { 0% { transform: scale(0.4); } 70% { transform: scale(1.15); } 100% { transform: scale(1); } }
    @keyframes rise { from { opacity: 0; transform: translateY(10px); } }
    @media (prefers-reduced-motion: reduce) { .emoji.pop, .big-emoji, .more { animation: none; } }
  `,
})
export class ReviewSheetComponent {
  protected readonly guest = inject(GuestStore);
  readonly open = input(false);
  readonly closed = output<void>();

  protected readonly five = [1, 2, 3, 4, 5];
  protected readonly MOOD = MOOD;
  protected readonly EMOJI = EMOJI;
  protected readonly label = REVIEW_TAG_LABEL;
  protected readonly rating = signal(0);
  protected readonly hover = signal(0);
  protected readonly food = signal(0);
  protected readonly service = signal(0);
  protected readonly tags = signal<ReadonlySet<ReviewTag>>(new Set());
  protected readonly comment = signal('');
  protected readonly busy = signal(false);
  protected readonly sent = signal(false);
  protected readonly error = signal('');
  protected readonly restaurant = computed(() => this.guest.menu()?.restaurant?.name ?? 'The restaurant');
  /** Praise for happy guests, problems for unhappy ones, both in the middle. */
  protected readonly tagChoices = computed<ReviewTag[]>(() => {
    const r = this.rating();
    if (r >= 4) return [...REVIEW_TAGS.good];
    if (r <= 2) return [...REVIEW_TAGS.bad];
    return [...REVIEW_TAGS.good.slice(0, 3), ...REVIEW_TAGS.bad.slice(0, 3)];
  });

  constructor() {
    // Opening the sheet starts from the guest's saved rating (if any).
    effect(() => {
      if (!this.open()) return;
      untracked(() => {
        const r = this.guest.session()?.review;
        this.sent.set(false);
        this.error.set('');
        this.rating.set(r?.rating ?? 0);
        this.food.set(r?.food ?? 0);
        this.service.set(r?.service ?? 0);
        this.tags.set(new Set((r?.tags ?? []) as ReviewTag[]));
        this.comment.set(r?.comment ?? '');
      });
    });
  }

  protected setRating(n: number) {
    this.rating.set(n);
    // Keep only tags that still fit the new mood.
    const allowed = new Set(this.tagChoices());
    this.tags.update((t) => new Set([...t].filter((x) => allowed.has(x))));
    navigator.vibrate?.(12);
  }

  protected toggleTag(t: ReviewTag) {
    this.tags.update((s) => {
      const n = new Set(s);
      if (n.has(t)) n.delete(t);
      else n.add(t);
      return n;
    });
  }

  protected async submit() {
    if (!this.rating()) return;
    this.busy.set(true);
    this.error.set('');
    try {
      await this.guest.submitReview({
        rating: this.rating(), food: this.food() || null, service: this.service() || null,
        tags: [...this.tags()], comment: this.comment().trim() || null,
      });
      this.sent.set(true);
    } catch (err) {
      this.error.set(errorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }
}
