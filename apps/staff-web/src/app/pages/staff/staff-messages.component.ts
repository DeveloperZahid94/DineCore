import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, effect, inject, input, signal, untracked } from '@angular/core';
import { DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { IconComponent, PagesComponent, paged } from '@dinecore/ui';
import { API_URL, BranchStore, ToastService } from '@dinecore/web-core';
import { opsError } from '../orders/ops-shared';

interface Sent {
  id: string; body: string; at: string; from: string; mine: boolean; to: string | null; toAll: boolean; readBy: string[]; audience: number;
}

/** Owners / managers write to the team (everyone at this branch, or one person) and see who has read it. */
@Component({
  selector: 'dc-staff-messages',
  imports: [FormsModule, IconComponent, DatePipe, PagesComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <form class="dc-card compose" (ngSubmit)="send()" novalidate>
      <h2><dc-icon name="send" [size]="18" />Message your team</h2>
      <div class="row">
        <label class="dc-field to"><span>To</span>
          <select class="dc-select" name="to" [ngModel]="to()" (ngModelChange)="to.set($event)">
            <option value="">Everyone at {{ branches.current()?.name }}</option>
            @for (s of people(); track s.id) { <option [value]="s.id">{{ s.fullName }}</option> }
          </select></label>
      </div>
      <label class="dc-field"><span>Message</span>
        <textarea class="dc-textarea" name="body" rows="3" maxlength="1000" placeholder="e.g. Staff meeting at 4 pm today. Full uniform please."
                  [ngModel]="body()" (ngModelChange)="body.set($event)"></textarea></label>
      <div class="actions"><small class="dc-faint">It appears on their dashboard straight away; they tap “Got it” when they've read it.</small>
        <button type="submit" class="dc-btn dc-btn--primary" [disabled]="!body().trim() || busy()"><dc-icon name="send" [size]="15" />Send</button></div>
    </form>

    <section class="dc-card">
      <h2>Sent</h2>
      <ul class="sent">
        @for (m of sentPage.items(); track m.id) {
          <li>
            <div class="mb">
              <p class="meta"><strong>{{ m.toAll ? 'Everyone' : m.to }}</strong> · {{ m.at | date: 'd MMM, h:mm a' }} · from {{ m.mine ? 'you' : m.from }}</p>
              <p class="body">{{ m.body }}</p>
              <p class="read" [class.all]="m.readBy.length >= m.audience">
                <dc-icon name="checkAll" [size]="14" />Read by {{ m.readBy.length }} of {{ m.audience }}@if (m.readBy.length) { · {{ m.readBy.join(', ') }} }</p>
            </div>
            <button type="button" class="dc-btn dc-btn--ghost dc-btn--sm" (click)="remove(m)" [disabled]="busy()" [attr.aria-label]="'Take back message'">Take back</button>
          </li>
        } @empty { <li class="dc-faint none">No messages yet.</li> }
      </ul>
      <dc-pages [of]="sentPage" label="Message pages" />
    </section>
  `,
  styles: `
    :host { display: grid; gap: var(--dc-space-4); grid-template-columns: 1fr; }
    @media (min-width: 1100px) { :host { grid-template-columns: 1fr 1.2fr; align-items: start; } }
    h2 { display: flex; align-items: center; gap: 8px; font-size: var(--dc-text-lg); margin-bottom: var(--dc-space-3); }
    .compose { display: flex; flex-direction: column; gap: var(--dc-space-3); .dc-select { min-height: 44px; } }
    .actions { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; .dc-btn { min-height: 44px; } small { flex: 1; } }
    .sent { list-style: none; margin: 0; padding: 0;
      li { display: flex; align-items: flex-start; gap: 10px; padding: 12px 0; border-top: 1px solid var(--dc-border); }
      .mb { flex: 1; min-width: 0; } .meta { margin: 0; font-size: var(--dc-text-xs); color: var(--dc-text-faint); }
      .body { margin: 2px 0 4px; white-space: pre-wrap; overflow-wrap: anywhere; }
      .read { display: flex; align-items: center; gap: 5px; margin: 0; font-size: var(--dc-text-xs); color: var(--dc-text-muted);
        &.all { color: var(--dc-success); } } }
    .none { padding: 10px 0; }
  `,
})
export class StaffMessagesComponent {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly toast = inject(ToastService);
  protected readonly branches = inject(BranchStore);

  readonly staff = input<{ id: string; fullName: string; status: string; isSelf: boolean; branchIds: string[] }[]>([]);
  protected readonly people = () => {
    const b = this.branches.currentId();
    return this.staff().filter((s) => !s.isSelf && s.status === 'active' && (!s.branchIds.length || (b && s.branchIds.includes(b))));
  };
  protected readonly to = signal('');
  protected readonly body = signal('');
  protected readonly sent = signal<Sent[]>([]);
  protected readonly sentPage = paged(() => this.sent());
  protected readonly busy = signal(false);

  constructor() {
    effect(() => {
      this.branches.currentId();
      untracked(() => void this.load());
    });
  }

  async load() {
    const b = this.branches.currentId();
    if (!b) return;
    try {
      this.sent.set(await firstValueFrom(this.http.get<Sent[]>(`${this.api}/api/v1/branches/${b}/messages`)));
    } catch (err) {
      this.toast.error(opsError(err));
    }
  }

  protected async send() {
    const b = this.branches.currentId();
    if (!b || !this.body().trim()) return;
    this.busy.set(true);
    try {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/branches/${b}/messages`, { toUserId: this.to() || null, body: this.body().trim() }));
      this.toast.success('Message sent');
      this.body.set('');
      await this.load();
    } catch (err) {
      this.toast.error(opsError(err));
    } finally {
      this.busy.set(false);
    }
  }

  protected async remove(m: Sent) {
    this.busy.set(true);
    try {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/messages/${m.id}/delete`, {}));
      this.toast.success('Message taken back');
      await this.load();
    } catch (err) {
      this.toast.error(opsError(err));
    } finally {
      this.busy.set(false);
    }
  }
}
