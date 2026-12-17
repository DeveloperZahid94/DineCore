import { ChangeDetectionStrategy, Component, ElementRef, computed, effect, inject, signal, viewChild } from '@angular/core';
import { DatePipe } from '@angular/common';
import { ServiceStatusStore } from '@dinecore/web-core';
import { IconComponent } from './icon.component';
import { NoticeBarComponent } from './notice-bar.component';

/**
 * Put once at the top of an app. Shows messages from DineCore, and covers the app while the
 * service is stopped. Extra buttons for the stopped screen (e.g. sign out) go inside.
 */
@Component({
  selector: 'dc-service-status',
  imports: [NoticeBarComponent, IconComponent, DatePipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div role="status">
      @for (n of shown(); track n.id) {
        <dc-notice-bar [tone]="n.tone" [message]="n.message" [stopsAt]="n.stopsAt" [closable]="!n.stopsAt" (closed)="hide(n.id)" />
      }
    </div>
    <!-- A modal dialog: everything behind it is out of reach, for the keyboard too. It cannot be closed. -->
    <dialog #stop aria-labelledby="dc-stopped" (cancel)="$event.preventDefault()">
      @if (stopped(); as s) {
        <div class="card">
          <span class="dc-icon-tile dc-icon-tile--lg" [class.dc-icon-tile--info]="s.everyone" [class.dc-icon-tile--danger]="!s.everyone" aria-hidden="true"><dc-icon [name]="s.everyone ? 'settings' : 'lock'" [size]="26" /></span>
          <h1 id="dc-stopped">{{ s.everyone ? 'Down for maintenance' : 'Service paused' }}</h1>
          <p>{{ s.message }}</p>
          @if (s.until) { <p class="until">Expected back {{ s.until | date: 'EEE d MMM, HH:mm' }}</p> }
          <div class="actions">
            <button type="button" class="dc-btn dc-btn--primary" [disabled]="checking()" (click)="check()"><dc-icon name="refresh" [size]="16" />{{ checking() ? 'Checking…' : 'Try again' }}</button>
            <ng-content />
          </div>
        </div>
      }
    </dialog>
  `,
  styles: `
    :host { display: block; }
    dialog { width: 100%; max-width: none; height: 100dvh; max-height: none; margin: 0; padding: 24px; border: 0; background: var(--dc-bg); color: var(--dc-text); }
    dialog[open] { display: grid; place-items: center; }
    .card { display: flex; flex-direction: column; align-items: center; gap: 14px; max-width: 460px; text-align: center; }
    h1 { margin: 0; font-size: var(--dc-text-2xl); }
    p { margin: 0; color: var(--dc-text-muted); overflow-wrap: anywhere; }
    .until { font-weight: 700; color: var(--dc-text); }
    .actions { display: flex; flex-wrap: wrap; justify-content: center; gap: 10px; margin-top: 8px; }
  `,
})
export class ServiceStatusComponent {
  private readonly store = inject(ServiceStatusStore);
  private readonly dialog = viewChild.required<ElementRef<HTMLDialogElement>>('stop');
  private readonly hidden = signal<string[]>([]);
  protected readonly checking = signal(false);
  protected readonly stopped = computed(() => this.store.status()?.stopped ?? null);
  protected readonly shown = computed(() => (this.store.status()?.notices ?? []).filter((n) => !this.hidden().includes(n.id)));

  constructor() {
    effect(() => {
      const el = this.dialog().nativeElement;
      if (this.stopped() && !el.open) el.showModal();
      else if (!this.stopped() && el.open) el.close();
    });
  }

  protected hide(id: string) {
    this.hidden.update((h) => [...h, id]);
  }

  protected async check() {
    this.checking.set(true);
    await this.store.load();
    this.checking.set(false);
  }
}
