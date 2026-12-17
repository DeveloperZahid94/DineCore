import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, input, output, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { IconComponent } from './icon.component';
import { timeLeft } from './countdown';

/** One message across the top of an app, with a countdown when the service will stop. */
@Component({
  selector: 'dc-notice-bar',
  imports: [IconComponent, DatePipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="bar" [class.warning]="tone() === 'warning'" [class.danger]="tone() === 'danger'">
      <dc-icon [name]="tone() === 'info' ? 'info' : 'warning'" [size]="18" />
      <p>{{ message() }}@if (stopsAt(); as at) { <strong> Service stops {{ left() }} ({{ at | date: 'd MMM, HH:mm' }}).</strong> }</p>
      @if (closable()) { <button type="button" aria-label="Hide this message" (click)="closed.emit()"><dc-icon name="close" [size]="16" /></button> }
    </div>
  `,
  styles: `
    :host { --c: var(--dc-info); display: block; }
    .warning { --c: var(--dc-warning); } .danger { --c: var(--dc-danger); }
    .bar { display: flex; align-items: center; gap: 10px; min-height: 44px; padding: 8px var(--dc-space-4); font-size: var(--dc-text-sm); color: var(--dc-text);
      border-bottom: 1px solid color-mix(in oklab, var(--c) 45%, transparent); background: color-mix(in oklab, var(--c) 16%, var(--dc-bg)); }
    .bar > dc-icon { flex: none; color: var(--c); }
    p { flex: 1; margin: 0; overflow-wrap: anywhere; }
    button { flex: none; display: grid; place-items: center; width: 44px; height: 44px; margin: -8px -8px -8px 0; border: 0; background: none; color: inherit; cursor: pointer; }
    @media print { :host { display: none; } }
  `,
})
export class NoticeBarComponent {
  readonly tone = input<'info' | 'warning' | 'danger'>('info');
  readonly message = input.required<string>();
  readonly stopsAt = input<string | null>(null);
  readonly closable = input(false);
  readonly closed = output<void>();
  private readonly now = signal(Date.now());
  protected readonly left = computed(() => timeLeft(this.stopsAt() ?? '', this.now()));

  constructor() {
    const t = setInterval(() => this.now.set(Date.now()), 30_000);
    inject(DestroyRef).onDestroy(() => clearInterval(t));
  }
}
