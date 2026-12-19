import { ChangeDetectionStrategy, Component, OnInit, computed, inject, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { IconComponent, PAGE_SIZE, PagerComponent, SheetComponent, timeLeft } from '@dinecore/ui';
import { ToastService, errorMessage } from '@dinecore/web-core';
import { NoticeFormComponent } from './notice-form.component';
import { PlatformApi, type Notice, type NoticesOverview } from './platform-api';

/** Messages to restaurants, paused restaurants and maintenance mode. */
@Component({
  selector: 'dc-notices',
  imports: [DatePipe, IconComponent, PagerComponent, SheetComponent, NoticeFormComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (maintenance(); as m) {
      <p class="dc-alert on" role="alert"><dc-icon name="settings" [size]="18" /><span><strong>Maintenance mode is on.</strong> No restaurant can work right now.</span>
        <button type="button" class="dc-btn dc-btn--primary" [disabled]="busy()" (click)="end(m)">Switch it off</button></p>
    }
    <section class="dc-card dc-card--flush">
      <div class="head"><div><h2>Messages</h2><p class="dc-faint">Tell restaurants something, pause one of them, or stop everyone for maintenance. A message is deleted when you remove it or when it ends; the audit log keeps the record.</p></div>
        <button type="button" class="dc-btn dc-btn--primary" [disabled]="!data()" (click)="creating.set(true)"><dc-icon name="plus" [size]="16" />New message</button></div>
      @if (error()) { <p class="dc-alert" role="alert">{{ error() }}</p> }
      <div class="dc-table-wrap"><table class="dc-table">
        <thead><tr><th scope="col">For</th><th scope="col">Message</th><th scope="col">Now</th><th scope="col" class="act"><span class="dc-sr-only">Actions</span></th></tr></thead>
        <tbody>
          @for (n of data()?.items ?? []; track n.id) {
            <tr [class.over]="n.state === 'over'">
              <td><strong>{{ n.tenantName ?? 'All restaurants' }}</strong><br /><span class="dc-faint small">{{ n.createdAt | date: 'd MMM, HH:mm' }}</span></td>
              <td class="msg">{{ n.message }}@if (n.guestMessage) { <br /><span class="dc-faint small">Guests: {{ n.guestMessage }}</span> }</td>
              <td><span class="dc-badge" [class.dc-badge--danger]="n.state === 'stopped'" [class.dc-badge--success]="n.state === 'showing'" [class.dc-badge--info]="n.state === 'planned'">{{ label(n) }}</span>
                <br /><span class="dc-faint small">{{ detail(n) }}@if (n.state !== 'over' && n.endsAt) { Until {{ n.endsAt | date: 'd MMM, HH:mm' }}. }@if (n.state !== 'over' && n.untilPaid) { Until the bill is paid. }</span></td>
              <td class="act">@if (n.state !== 'over') { <button type="button" class="dc-btn dc-btn--sm" [disabled]="busy()" (click)="end(n)">{{ n.state === 'stopped' ? 'Switch back on' : 'Remove' }}</button> }</td>
            </tr>
          } @empty { <tr><td colspan="4"><div class="dc-empty"><dc-icon name="bell" [size]="32" /><strong>No messages showing</strong></div></td></tr> }
        </tbody>
      </table></div>
      <dc-pager [total]="data()?.total ?? 0" [page]="page()" [pageSize]="size" [sizes]="[]" label="Message pages" (pageChange)="go($event)" />
    </section>

    <dc-sheet [open]="creating()" label="New message" [wide]="true" [xl]="true" (closed)="creating.set(false)">
      @if (creating()) { <dc-notice-form [restaurants]="data()?.restaurants ?? []" (saved)="creating.set(false); go(1)" /> }
    </dc-sheet>
  `,
  styles: `
    :host { display: flex; flex-direction: column; gap: var(--dc-space-4); }
    .on { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; margin: 0; span { flex: 1; } }
    .head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; padding: var(--dc-space-4); p { margin: 4px 0 0; font-size: var(--dc-text-sm); } }
    h2 { margin: 0; font-family: var(--dc-font-sans); font-size: var(--dc-text-lg); font-weight: 800; }
    .msg { min-width: 240px; overflow-wrap: anywhere; } .small { font-size: var(--dc-text-xs); } .act { text-align: right; white-space: nowrap; } .over { opacity: 0.6; }
  `,
})
export class NoticesComponent implements OnInit {
  private readonly api = inject(PlatformApi);
  private readonly toast = inject(ToastService);
  protected readonly size = PAGE_SIZE;
  protected readonly data = signal<NoticesOverview | null>(null);
  protected readonly page = signal(1);
  protected readonly creating = signal(false);
  protected readonly busy = signal(false);
  protected readonly error = signal('');
  protected readonly maintenance = computed(() => this.data()?.items.find((n) => n.state === 'stopped' && !n.tenantId));

  ngOnInit() {
    return this.go(1);
  }

  protected async go(page: number) {
    this.page.set(page);
    try {
      this.data.set(await this.api.notices(this.size, (page - 1) * this.size));
      this.error.set('');
    } catch (err) {
      this.error.set(errorMessage(err));
    }
  }

  protected label(n: Notice) {
    return n.state === 'stopped' ? (n.tenantId ? 'Paused' : 'Maintenance') : { planned: 'Planned', showing: 'Showing', over: 'Over' }[n.state];
  }

  protected detail(n: Notice) {
    return n.state === 'showing' && n.stopsAt ? `Stops ${timeLeft(n.stopsAt, Date.now())}. ` : '';
  }

  protected async end(n: Notice) {
    this.busy.set(true);
    try {
      await this.api.endNotice(n.id);
      this.toast.success(n.state === 'stopped' ? `${n.tenantName ?? 'Every restaurant'} can work again.` : 'Message removed.');
      await this.go(this.page());
    } catch (err) {
      this.toast.error(errorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }
}
