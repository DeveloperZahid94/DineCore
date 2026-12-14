import { ChangeDetectionStrategy, Component, DestroyRef, inject, signal } from '@angular/core';
import { IconComponent } from '@dinecore/ui';
import { waitLabel } from '../pages/orders/ops-shared';
import { CALL_TEXT, CallAlarmService } from '../core/call-alarm.service';

/**
 * Guest calls ringing for this person, on every screen, until accepted.
 * Only "Accept" — the guest is told right away that someone is coming.
 */
@Component({
  selector: 'dc-call-alarm',
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (calls().length) {
      <section class="alarm" role="alertdialog" aria-live="assertive" [attr.aria-label]="calls().length + ' guest call(s) waiting'">
        @if (!alarm.soundReady()) {
          <p class="sound"><dc-icon name="bellOff" [size]="14" />Tap anywhere to turn on the ringing sound</p>
        }
        @for (c of calls(); track c.id) {
          <article class="call" [class.help]="!c.mine">
            <span class="bell" aria-hidden="true"><dc-icon name="bell" [size]="22" /></span>
            <div class="t">
              <strong>Table {{ c.tableLabel }} {{ text[c.kind] }}@if (c.mine) { you }</strong>
              <small>@if (c.note) { “{{ c.note }}” · }{{ wait(c.createdAt) }}@if (!c.mine && c.assignedName) { · {{ first(c.assignedName) }} hasn't answered }@if (!c.mine && !c.assignedName) { · no waiter yet }</small>
            </div>
            <button type="button" class="accept" (click)="alarm.accept(c)" [disabled]="alarm.accepting() === c.id">
              <dc-icon name="check" [size]="18" />{{ alarm.accepting() === c.id ? 'Accepting…' : 'Accept' }}</button>
          </article>
        }
      </section>
    }
  `,
  styles: `
    .alarm { position: fixed; z-index: calc(var(--dc-z-toast) + 1); left: 50%; top: 76px; transform: translateX(-50%);
      display: flex; flex-direction: column; gap: 8px; width: min(calc(100% - 24px), 560px); }
    .sound { display: flex; align-items: center; justify-content: center; gap: 6px; margin: 0; padding: 6px 12px; border-radius: 999px;
      font-size: var(--dc-text-xs); font-weight: 800; color: var(--dc-warning); background: var(--dc-glass-strong); border: 1px solid var(--dc-border); }
    .call { display: flex; align-items: center; gap: 12px; padding: 12px 12px 12px 14px; border-radius: 18px; color: var(--dc-text);
      border: 2px solid var(--dc-brand); background: var(--dc-glass-strong); backdrop-filter: var(--dc-blur);
      box-shadow: 0 0 0 0 color-mix(in oklab, var(--dc-brand) 60%, transparent), var(--dc-shadow-lg);
      animation: ring-in 0.35s var(--dc-ease-spring), glow 1.8s ease-out infinite;
      &.help { border-color: var(--dc-danger); } }
    .bell { display: grid; place-items: center; width: 44px; height: 44px; flex: none; border-radius: 14px; color: var(--dc-brand-2);
      background: color-mix(in oklab, var(--dc-brand) 20%, transparent); animation: shake 1.8s ease-in-out infinite; }
    .t { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px;
      strong { font-size: var(--dc-text-md); } small { color: var(--dc-text-muted); font-size: var(--dc-text-xs); } }
    .accept { display: inline-flex; align-items: center; gap: 6px; min-height: 52px; padding: 0 22px; border: 0; border-radius: 14px; cursor: pointer;
      font: 900 var(--dc-text-md) var(--dc-font-sans); color: var(--dc-brand-ink); background: var(--dc-gradient);
      &:disabled { opacity: 0.7; cursor: progress; } }
    @keyframes ring-in { from { opacity: 0; transform: translateY(-10px) scale(0.98); } }
    @keyframes glow { 0% { box-shadow: 0 0 0 0 color-mix(in oklab, var(--dc-brand) 55%, transparent), var(--dc-shadow-lg); }
      100% { box-shadow: 0 0 0 14px transparent, var(--dc-shadow-lg); } }
    @keyframes shake { 0%, 60%, 100% { transform: rotate(0); } 10%, 30%, 50% { transform: rotate(-14deg); } 20%, 40% { transform: rotate(14deg); } }
    @media (prefers-reduced-motion: reduce) { .call, .bell { animation: none; } }
  `,
})
export class CallAlarmComponent {
  protected readonly alarm = inject(CallAlarmService);
  protected readonly calls = this.alarm.ringing;
  protected readonly text = CALL_TEXT;
  private readonly now = signal(Date.now());

  constructor() {
    const t = setInterval(() => this.now.set(Date.now()), 10_000);
    inject(DestroyRef).onDestroy(() => clearInterval(t));
  }

  protected wait(iso: string) {
    const w = waitLabel(iso, this.now());
    return /\d/.test(w) ? `${w} ago` : w;
  }

  protected first(name: string) {
    return name.split(/\s+/)[0];
  }
}
