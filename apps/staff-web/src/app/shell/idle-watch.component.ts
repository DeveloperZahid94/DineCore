import { ChangeDetectionStrategy, Component, DestroyRef, NgZone, computed, effect, inject, input, signal } from '@angular/core';
import { AuthStore } from '@dinecore/web-core';
import { IconComponent, SheetComponent } from '@dinecore/ui';

/** Seconds the "Are you still there?" question waits before signing out. */
const ANSWER_SECONDS = 60;
/** Last use, shared by every tab of this browser, so working in one tab keeps the others signed in. */
const KEY = 'dc.lastActive';
const EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'scroll'] as const;

/**
 * Signs out a screen nobody is using, after the restaurant's idle limit
 * (Settings → Security; off unless set). First asks "Are you still there?" for a
 * minute. A device that slept past the limit is signed out as soon as it wakes.
 * Paused on the kitchen display, which is meant to be watched, not touched.
 */
@Component({
  selector: 'dc-idle-watch',
  imports: [SheetComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dc-sheet [open]="asking()" label="Are you still there?" (closed)="stay()">
      <div class="body">
        <h2><span class="dc-icon-tile dc-icon-tile--warning"><dc-icon name="clock" [size]="18" /></span>Are you still there?</h2>
        <p>Nobody has used this screen for {{ minutesText() }}. To keep the restaurant safe you will be signed out in
          <strong class="dc-mono" aria-live="off">{{ secondsLeft() }}</strong> seconds.</p>
        <div class="actions">
          <button type="button" class="dc-btn" (click)="signOut()"><dc-icon name="logout" [size]="16" />Sign out</button>
          <button type="button" class="dc-btn dc-btn--primary" (click)="stay()"><dc-icon name="check" [size]="16" />I'm still here</button>
        </div>
      </div>
    </dc-sheet>
  `,
  styles: `
    .body { display: flex; flex-direction: column; gap: 14px; padding: 32px var(--dc-gutter) 24px; }
    h2 { display: flex; align-items: center; gap: 10px; font-size: var(--dc-text-xl); padding-right: 40px; }
    p { color: var(--dc-text-muted); }
    strong { color: var(--dc-text); }
    .actions { display: flex; justify-content: flex-end; gap: 10px; margin-top: 8px; flex-wrap: wrap; }
  `,
})
export class IdleWatchComponent {
  /** True on screens that stay up without being touched (the kitchen display). */
  readonly paused = input(false);

  private readonly auth = inject(AuthStore);
  private readonly zone = inject(NgZone);

  private readonly limitMs = computed(() => (this.auth.user()?.idleMinutes ?? 0) * 60_000);
  protected readonly asking = signal(false);
  protected readonly secondsLeft = signal(ANSWER_SECONDS);
  protected readonly minutesText = computed(() => {
    const m = this.auth.user()?.idleMinutes ?? 0;
    return m >= 60 && m % 60 === 0 ? `${m / 60} hour${m === 60 ? '' : 's'}` : `${m} minutes`;
  });

  private lastActive = Date.now();
  private lastWritten = 0;

  constructor() {
    const onActivity = () => {
      if (!this.asking()) this.touch();
    };
    // Outside Angular: these fire constantly and change nothing on screen.
    this.zone.runOutsideAngular(() => {
      for (const e of EVENTS) document.addEventListener(e, onActivity, { capture: true, passive: true });
    });
    const tick = this.zone.runOutsideAngular(() => setInterval(() => this.zone.run(() => this.check()), 1000));
    inject(DestroyRef).onDestroy(() => {
      clearInterval(tick);
      for (const e of EVENTS) document.removeEventListener(e, onActivity, { capture: true });
    });
    // Starting, changing the limit or leaving the kitchen display counts as use.
    effect(() => {
      this.limitMs();
      if (this.paused()) this.asking.set(false);
      this.touch(true);
    });
  }

  protected stay() {
    this.asking.set(false);
    this.touch(true);
  }

  protected async signOut() {
    this.asking.set(false);
    const m = this.auth.user()?.idleMinutes;
    await this.auth.endSession(m ? `You were signed out after ${this.minutesText()} without activity.` : null);
    // The shell sends a signed-out screen to the sign-in page.
  }

  private touch(force = false) {
    const now = Date.now();
    this.lastActive = now;
    // Share with other tabs, at most every 5 seconds.
    if (force || now - this.lastWritten > 5000) {
      this.lastWritten = now;
      try {
        localStorage.setItem(KEY, String(now));
      } catch {
        // private mode: this tab alone
      }
    }
  }

  private check() {
    const limit = this.limitMs();
    if (!limit || this.paused() || !this.auth.user()) {
      if (this.asking()) this.asking.set(false);
      return;
    }
    let shared = 0;
    try {
      shared = Number(localStorage.getItem(KEY)) || 0;
    } catch {
      // ignore
    }
    const idle = Date.now() - Math.max(this.lastActive, shared);
    if (idle >= limit + ANSWER_SECONDS * 1000) {
      void this.signOut();
    } else if (idle >= limit) {
      this.secondsLeft.set(Math.ceil((limit + ANSWER_SECONDS * 1000 - idle) / 1000));
      this.asking.set(true);
    } else if (this.asking()) {
      this.asking.set(false); // answered in another tab
    }
  }
}
