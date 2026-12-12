import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  effect,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import type { PublicMenu, PublicMenuItem } from '@dinecore/contracts';
import { toMinor } from '@dinecore/domain';
import { MoneyPipe, SheetComponent } from '@dinecore/ui';
import { ConciergeService } from './concierge.service';

interface Message {
  from: 'guest' | 'ai';
  text: string;
  items?: PublicMenuItem[];
}

const SUGGESTIONS = [
  'Something spicy under 2000',
  'Light & healthy',
  'Vegetarian please',
  'Great for sharing',
  'Surprise me',
];

@Component({
  selector: 'dc-concierge-sheet',
  imports: [SheetComponent, MoneyPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dc-sheet
      [open]="open()"
      label="AI menu concierge"
      (closed)="closed.emit()"
    >
      <header class="head">
        <span class="orb" aria-hidden="true"></span>
        <div>
          <h2>Menu Concierge</h2>
          <p>Tell me what you're in the mood for.</p>
        </div>
      </header>

      <div class="thread" #thread aria-live="polite">
        @if (messages().length === 0) {
          <p class="ai bubble">
            Hi! I know every dish at {{ menu().restaurant.name }}. Ask for a
            flavour, a budget or a dietary need.
          </p>
        }
        @for (m of messages(); track $index) {
          <div
            class="bubble"
            [class.ai]="m.from === 'ai'"
            [class.guest]="m.from === 'guest'"
          >
            <p>{{ m.text }}</p>
            @if (m.items?.length) {
              <ul class="picks">
                @for (it of m.items; track it.id) {
                  <li>
                    <button type="button" (click)="selectItem.emit(it)">
                      @if (it.imageUrl) {
                        <img [src]="it.imageUrl" alt="" loading="lazy" />
                      }
                      <span class="pick-name">{{ it.name }}</span>
                      <span class="pick-price">{{
                        minor(it.basePrice)
                          | money
                            : menu().restaurant.currency
                            : menu().restaurant.locale
                      }}</span>
                    </button>
                  </li>
                }
              </ul>
            }
          </div>
        }
        @if (thinking()) {
          <div class="bubble ai typing" aria-label="Thinking">
            <span></span><span></span><span></span>
          </div>
        }
      </div>

      <div class="suggestions dc-no-scrollbar">
        @for (s of suggestions; track s) {
          <button type="button" (click)="ask(s)" [disabled]="thinking()">
            {{ s }}
          </button>
        }
      </div>

      <form
        class="composer"
        (submit)="$event.preventDefault(); ask(input.value); input.value = ''"
      >
        <label class="dc-sr-only" for="concierge-input"
          >Ask the concierge</label
        >
        <input
          #input
          id="concierge-input"
          type="text"
          maxlength="200"
          autocomplete="off"
          placeholder="e.g. something cheesy for two"
          [disabled]="thinking()"
        />
        <button type="submit" aria-label="Send" [disabled]="thinking()">
          ↑
        </button>
      </form>
      <p class="disclaimer">
        AI suggestions can be imperfect — always tell staff about allergies.
      </p>
    </dc-sheet>
  `,
  styleUrl: './concierge-sheet.component.scss',
})
export class ConciergeSheetComponent {
  readonly open = input(false);
  readonly menu = input.required<PublicMenu>();
  readonly initialQuestion = input<string | null>(null);
  readonly closed = output<void>();
  readonly selectItem = output<PublicMenuItem>();

  private readonly concierge = inject(ConciergeService);
  private readonly thread = viewChild<ElementRef<HTMLElement>>('thread');

  protected readonly suggestions = SUGGESTIONS;
  protected readonly messages = signal<Message[]>([]);
  protected readonly thinking = signal(false);
  protected readonly minor = toMinor;

  constructor() {
    effect(() => {
      const q = this.initialQuestion();
      if (this.open() && q) queueMicrotask(() => this.ask(q));
    });
  }

  protected async ask(raw: string) {
    const question = raw.trim().slice(0, 200);
    if (!question || this.thinking()) return;
    this.messages.update((m) => [...m, { from: 'guest', text: question }]);
    this.thinking.set(true);
    this.scrollToEnd();
    try {
      const answer = await this.concierge.ask(question, this.menu());
      this.messages.update((m) => [
        ...m,
        { from: 'ai', text: answer.text, items: answer.items },
      ]);
    } catch {
      this.messages.update((m) => [
        ...m,
        {
          from: 'ai',
          text: 'Sorry, I could not answer that right now. Please try again.',
        },
      ]);
    } finally {
      this.thinking.set(false);
      this.scrollToEnd();
    }
  }

  private scrollToEnd() {
    requestAnimationFrame(() => {
      const el = this.thread()?.nativeElement;
      el?.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    });
  }
}
