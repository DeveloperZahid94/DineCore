import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, OnInit, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { toE164 } from '@dinecore/domain';
import { API_URL, ToastService, errorCode, errorMessage } from '@dinecore/web-core';
import { IconComponent, PagerComponent } from '@dinecore/ui';

type Provider = 'meta' | 'twilio' | 'dev';
type Kind = 'order_confirmed' | 'order_ready' | 'order_cancelled' | 'receipt' | 'reservation_confirmed' | 'reservation_cancelled';

interface Settings {
  configured: boolean; provider: Provider; enabled: boolean;
  senderId: string | null; accountId: string | null; secretHint: string | null; hasSecret: boolean;
  defaultCountryCode: string; templateLanguage: string;
  sendOrderUpdates: boolean; sendReceipts: boolean; sendReservations: boolean;
  templates: Partial<Record<Kind, string>>;
  lastTestAt: string | null; lastTestOk: boolean | null; lastError: string | null;
  version: number; optedIn: number; sent30d: number;
  templateVariables: Record<Kind, { label: string; vars: string[] }>;
  devProviderAllowed: boolean; tokensSupported: boolean;
}
interface LogRow { id: string; kind: string; to: string; status: 'queued' | 'sending' | 'sent' | 'failed' | 'skipped'; attempts: number; error: string | null; createdAt: string; summary: string; branch: string | null }

const STATUS_BADGE: Record<LogRow['status'], string> = {
  queued: 'dc-badge--info', sending: 'dc-badge--info', sent: 'dc-badge--success', failed: 'dc-badge--danger', skipped: '',
};

/**
 * WhatsApp notifications for the whole restaurant: who sends them (Meta or
 * Twilio, with the restaurant's own number), which messages go out, the
 * approved templates, a test button and the delivery log.
 */
@Component({
  selector: 'dc-whatsapp-settings',
  imports: [FormsModule, IconComponent, PagerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (doc(); as d) {
      <div class="split">
        <form class="dc-card form" (ngSubmit)="save()">
          <h2><span class="dc-icon-tile dc-icon-tile--success"><dc-icon name="send" [size]="18" /></span>WhatsApp notifications</h2>
          <p class="dc-muted intro">Order updates, receipts and booking confirmations, sent from <strong>your own WhatsApp Business number</strong>,
            only to guests who said yes. Every message has a link to stop them.</p>

          <label class="onoff" [class.on]="f.enabled"><input type="checkbox" name="enabled" [(ngModel)]="f.enabled" />
            <span class="state">{{ f.enabled ? 'ON' : 'OFF' }}</span>
            <span>{{ f.enabled ? 'Guests are offered WhatsApp updates and messages are sent' : 'Switched off — guests are not offered updates and nothing is sent' }}</span></label>

          <fieldset class="seg-wrap">
            <legend>Send with</legend>
            <div class="seg" role="radiogroup" aria-label="WhatsApp provider">
              <button type="button" role="radio" [attr.aria-checked]="f.provider === 'meta'" (click)="f.provider = 'meta'">Meta Cloud API</button>
              <button type="button" role="radio" [attr.aria-checked]="f.provider === 'twilio'" (click)="f.provider = 'twilio'">Twilio</button>
              @if (d.devProviderAllowed) {
                <button type="button" role="radio" [attr.aria-checked]="f.provider === 'dev'" (click)="f.provider = 'dev'">Developer preview</button>
              }
            </div>
          </fieldset>

          @switch (f.provider) {
            @case ('meta') {
              <div class="dc-form-grid">
                <label class="dc-field"><span>Phone number ID</span><input class="dc-input" name="senderId" [(ngModel)]="f.senderId" inputmode="numeric" maxlength="64" placeholder="e.g. 106540352242922" />
                  <small>Meta Business → WhatsApp → API setup.</small></label>
                <label class="dc-field"><span>Access token</span><input class="dc-input" type="password" name="secret" [(ngModel)]="secret" autocomplete="off" maxlength="1000"
                  [placeholder]="tokenPlaceholder()" /><small>A permanent system-user token. Stored encrypted; never shown again.</small></label>
              </div>
            }
            @case ('twilio') {
              <div class="dc-form-grid">
                <label class="dc-field"><span>Account SID</span><input class="dc-input" name="accountId" [(ngModel)]="f.accountId" maxlength="64" placeholder="AC…" /></label>
                <label class="dc-field"><span>WhatsApp sender number</span><input class="dc-input" name="senderId" [(ngModel)]="f.senderId" maxlength="20" placeholder="+14155238886" /></label>
              </div>
              <label class="dc-field"><span>Auth token</span><input class="dc-input" type="password" name="secret" [(ngModel)]="secret" autocomplete="off" maxlength="1000"
                [placeholder]="tokenPlaceholder()" /><small>Stored encrypted; never shown again.</small></label>
            }
            @default {
              <p class="dc-alert dc-alert--info"><dc-icon name="info" [size]="16" /> Nothing leaves this computer: messages appear in the log below and in the API console. Use it to try the flow before connecting a real number.</p>
            }
          }

          <div class="dc-form-grid">
            <label class="dc-field"><span>Your country code</span><input class="dc-input" name="cc" [(ngModel)]="f.defaultCountryCode" inputmode="numeric" maxlength="4" />
              <small>Added to local numbers, e.g. 0300… becomes +92 300…</small></label>
            @if (f.provider !== 'dev') {
              <label class="dc-field"><span>Template language</span><input class="dc-input" name="lang" [(ngModel)]="f.templateLanguage" maxlength="5" placeholder="en" /></label>
            }
          </div>

          <fieldset class="checks">
            <legend>Send these</legend>
            <label class="dc-check"><input type="checkbox" name="o" [(ngModel)]="f.sendOrderUpdates" />Order updates <small class="dc-faint">received · ready · cancelled</small></label>
            <label class="dc-check"><input type="checkbox" name="r" [(ngModel)]="f.sendReceipts" />Receipts <small class="dc-faint">when the bill is paid</small></label>
            <label class="dc-check"><input type="checkbox" name="b" [(ngModel)]="f.sendReservations" />Booking confirmations <small class="dc-faint">and cancellations</small></label>
          </fieldset>

          @if (f.provider !== 'dev') {
            <details class="templates" [open]="!d.configured">
              <summary>Approved message templates</summary>
              <p class="dc-faint small">WhatsApp only delivers messages a business starts from <strong>approved templates</strong>.
                Create each template in {{ f.provider === 'meta' ? 'Meta WhatsApp Manager' : 'Twilio Content Template Builder' }} with these variables,
                then enter its {{ f.provider === 'meta' ? 'name' : 'Content SID (HX…)' }}. Left empty, a plain message is sent, which only arrives if the guest messaged you in the last 24 hours.</p>
              @for (k of kinds; track k) {
                <label class="dc-field tpl"><span>{{ d.templateVariables[k].label }}</span>
                  <input class="dc-input" [name]="'t-' + k" [ngModel]="f.templates[k] ?? ''" (ngModelChange)="setTemplate(k, $event)" maxlength="80"
                         [placeholder]="f.provider === 'meta' ? 'e.g. ' + k : 'HX…'" />
                  <small>@for (v of d.templateVariables[k].vars; track $index) { <code>{{ '{{' + ($index + 1) + '}}' }}</code> {{ v }}{{ $last ? '' : ' · ' }} }</small>
                </label>
              }
            </details>
          }

          @if (error()) { <p class="dc-alert" role="alert">{{ error() }}</p> }
          <div class="actions">
            <button type="submit" class="dc-btn dc-btn--primary" [disabled]="saving()"><dc-icon name="save" [size]="16" />{{ saving() ? 'Saving…' : 'Save' }}</button>
          </div>
        </form>

        <aside class="side">
          <div class="dc-card">
            <h3>At a glance</h3>
            <p class="status" [class.on]="d.enabled" role="status">
              <dc-icon [name]="d.enabled ? 'checkCircle' : 'warning'" [size]="16" />
              {{ d.enabled ? 'Live: guests see “Get updates on WhatsApp”' : (d.configured ? 'Saved but switched OFF — tick On and save' : 'Not set up yet') }}</p>
            <dl class="facts">
              <div><dt>Guests opted in</dt><dd>{{ d.optedIn }}</dd></div>
              <div><dt>Sent (30 days)</dt><dd>{{ d.sent30d }}</dd></div>
            </dl>
            @if (d.lastTestAt) {
              <p class="small" [class.ok]="d.lastTestOk" [class.bad]="!d.lastTestOk">
                <dc-icon [name]="d.lastTestOk ? 'checkCircle' : 'warning'" [size]="14" />Last test {{ d.lastTestOk ? 'worked' : 'failed' }}@if (d.lastError) { : {{ d.lastError }} }</p>
            }
          </div>
          <form class="dc-card test" (ngSubmit)="test()">
            <h3>Send a test</h3>
            <label class="dc-field"><span>Your WhatsApp number</span><input class="dc-input" type="tel" name="testPhone" [(ngModel)]="testPhone" placeholder="0300 1234567" /></label>
            <button type="submit" class="dc-btn" [disabled]="testing() || !d.configured"><dc-icon name="send" [size]="15" />{{ testing() ? 'Sending…' : 'Send test' }}</button>
            @if (!d.configured) { <small class="dc-faint">Save the settings first.</small> }
            @if (d.provider === 'meta') { <small class="dc-faint">Meta sends its standard “hello_world” template.</small> }
          </form>
          <div class="dc-card how">
            <h3>Consent, built in</h3>
            <ul>
              <li>Guests tick “Get updates on WhatsApp” on their phone; the exact wording is kept as proof.</li>
              <li>For bookings, staff tick “Guest agreed” only after asking.</li>
              <li>Every message has a stop link. Stopped numbers get nothing more.</li>
              <li>Numbers are deleted from tables a day after the visit, and from the log after 30 days.</li>
            </ul>
          </div>
        </aside>
      </div>

      <section class="dc-card dc-card--flush log">
        <header class="log-head"><h3>Message log <span class="dc-faint">{{ logTotal() }}</span></h3>
          <div class="log-tools">
            <select class="dc-select log-filter" [ngModel]="logStatus()" (ngModelChange)="logStatus.set($event); logPage.set(1); loadLog()" aria-label="Show messages">
              <option value="">All messages</option><option value="sent">Sent</option><option value="failed">Failed</option>
              <option value="queued">Waiting</option><option value="skipped">Skipped (no consent)</option>
            </select>
            <button type="button" class="dc-btn dc-btn--sm dc-btn--ghost" (click)="loadLog()"><dc-icon name="refresh" [size]="14" />Refresh</button>
          </div></header>
        @if (!log().length) {
          <p class="dc-faint pad">No messages yet.</p>
        } @else {
          <div class="dc-table-wrap">
            <table class="dc-table">
              <thead><tr><th scope="col">When</th><th scope="col">Message</th><th scope="col">To</th><th scope="col">Status</th></tr></thead>
              <tbody>
                @for (m of log(); track m.id) {
                  <tr>
                    <td>{{ when(m.createdAt) }}</td>
                    <td>{{ m.summary }}@if (m.branch) { <small class="dc-faint"> · {{ m.branch }}</small> }</td>
                    <td class="dc-mono">{{ m.to }}</td>
                    <td><span class="dc-badge {{ badge[m.status] }}">{{ m.status }}</span>@if (m.error) { <small class="err">{{ m.error }}</small> }</td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
          <dc-pager [total]="logTotal()" [page]="logPage()" [pageSize]="logSize()" [sizes]="[25, 50, 100]" label="Message log pages"
                    (pageChange)="logPage.set($event); loadLog()" (sizeChange)="logSize.set($event); logPage.set(1); loadLog()" />
        }
      </section>
    } @else if (error()) {
      <p class="dc-alert" role="alert">{{ error() }}</p>
    } @else {
      <div class="dc-skeleton" style="height: 420px"></div>
    }
  `,
  styles: `
    .split { display: grid; gap: var(--dc-space-4); grid-template-columns: 1fr; align-items: start; }
    @media (min-width: 1100px) { .split { grid-template-columns: minmax(0, 1.6fr) minmax(280px, 1fr); } }
    .form { display: flex; flex-direction: column; gap: var(--dc-space-4); }
    h2 { display: flex; align-items: center; gap: 12px; font-size: var(--dc-text-xl); }
    h3 { font: 800 var(--dc-text-md) var(--dc-font-sans); margin-bottom: var(--dc-space-3); }
    .intro { margin-top: -6px; }
    .onoff { display: flex; align-items: center; gap: 12px; min-height: 56px; padding: 10px 14px; border-radius: var(--dc-radius-md); cursor: pointer; font-weight: 700;
      border: 1px solid color-mix(in oklab, var(--dc-danger) 40%, var(--dc-border)); background: color-mix(in oklab, var(--dc-danger) 8%, transparent);
      input { width: 22px; height: 22px; accent-color: var(--dc-success); }
      .state { padding: 2px 10px; border-radius: var(--dc-radius-pill); font-size: var(--dc-text-xs); letter-spacing: 0.08em; background: var(--dc-danger); color: var(--dc-brand-ink); }
      &.on { border-color: color-mix(in oklab, var(--dc-success) 45%, var(--dc-border)); background: color-mix(in oklab, var(--dc-success) 10%, transparent);
        .state { background: var(--dc-success); } } }
    .status { display: flex; gap: 8px; align-items: center; margin-bottom: var(--dc-space-3); font-weight: 700; color: var(--dc-danger); font-size: var(--dc-text-sm);
      &.on { color: var(--dc-success); } }
    fieldset { border: 0; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
    legend { font-size: 0.7rem; font-weight: 800; letter-spacing: 0.09em; text-transform: uppercase; color: var(--dc-text-faint); margin-bottom: 8px; }
    .seg { display: inline-flex; flex-wrap: wrap; gap: 4px; padding: 4px; border-radius: var(--dc-radius-pill); border: 1px solid var(--dc-border); background: var(--dc-surface);
      button { min-height: 40px; padding: 0 16px; border-radius: var(--dc-radius-pill); border: 0; background: none; color: var(--dc-text-muted); font-weight: 700; cursor: pointer; }
      [aria-checked='true'] { background: var(--dc-surface-3); color: var(--dc-text); box-shadow: var(--dc-highlight); } }
    .checks .dc-check { min-height: 40px; }
    .templates { border: 1px solid var(--dc-border); border-radius: var(--dc-radius-md); padding: var(--dc-space-3) var(--dc-space-4);
      summary { cursor: pointer; font-weight: 800; min-height: 32px; display: flex; align-items: center; }
      &[open] { display: flex; flex-direction: column; gap: var(--dc-space-3); }
      code { font-size: 0.75em; padding: 1px 4px; border-radius: 4px; background: var(--dc-surface-3); } }
    .small { font-size: var(--dc-text-xs); }
    .actions { display: flex; justify-content: flex-end; }
    .side { display: flex; flex-direction: column; gap: var(--dc-space-4); }
    .facts { margin: 0; display: grid; grid-template-columns: 1fr 1fr; gap: 10px;
      div { padding: 10px 12px; border-radius: var(--dc-radius-sm); border: 1px solid var(--dc-border); }
      dt { font-size: var(--dc-text-xs); color: var(--dc-text-faint); font-weight: 700; }
      dd { margin: 0; font: 600 var(--dc-text-xl) var(--dc-font-display); } }
    .ok, .bad { display: flex; gap: 6px; align-items: flex-start; margin-top: var(--dc-space-3); }
    .ok { color: var(--dc-success); } .bad { color: var(--dc-danger); }
    .test { display: flex; flex-direction: column; gap: var(--dc-space-3); }
    .how ul { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 6px; color: var(--dc-text-muted); font-size: var(--dc-text-sm); }
    .log { margin-top: var(--dc-space-4); }
    .log-head { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; padding: var(--dc-space-4) var(--dc-space-5) 0; }
    .log-tools { display: flex; gap: 6px; align-items: center; } .log-filter { min-height: 40px; width: auto; }
    .pad { padding: var(--dc-space-4) var(--dc-space-5) var(--dc-space-5); }
    .err { display: block; color: var(--dc-danger); max-width: 360px; }
  `,
})
export class WhatsAppSettingsComponent implements OnInit {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly toast = inject(ToastService);

  protected readonly kinds: Kind[] = ['order_confirmed', 'order_ready', 'order_cancelled', 'receipt', 'reservation_confirmed', 'reservation_cancelled'];
  protected readonly badge = STATUS_BADGE;
  protected readonly doc = signal<Settings | null>(null);
  protected readonly log = signal<LogRow[]>([]);
  protected readonly logTotal = signal(0);
  protected readonly logPage = signal(1);
  protected readonly logSize = signal(25);
  protected readonly logStatus = signal('');
  protected readonly error = signal('');
  protected readonly saving = signal(false);
  protected readonly testing = signal(false);
  protected f = this.form(null);
  protected secret = '';
  protected testPhone = '';
  protected readonly tokenPlaceholder = computed(() => {
    const d = this.doc();
    return d?.hasSecret && d.provider === this.f.provider ? `Saved (ends in ${d.secretHint}) — leave blank to keep` : 'Paste the token';
  });

  ngOnInit() {
    void this.load();
    void this.loadLog();
  }

  private form(d: Settings | null) {
    return {
      provider: (d?.provider ?? 'dev') as Provider, enabled: d?.configured ? d.enabled : true, senderId: d?.senderId ?? '', accountId: d?.accountId ?? '',
      defaultCountryCode: d?.defaultCountryCode ?? '92', templateLanguage: d?.templateLanguage ?? 'en',
      sendOrderUpdates: d?.sendOrderUpdates ?? true, sendReceipts: d?.sendReceipts ?? true, sendReservations: d?.sendReservations ?? true,
      templates: { ...(d?.templates ?? {}) } as Partial<Record<Kind, string>>,
    };
  }

  async load() {
    try {
      const d = await firstValueFrom(this.http.get<Settings>(`${this.api}/api/v1/whatsapp-settings`));
      if (!d.devProviderAllowed && d.provider === 'dev') d.provider = 'meta';
      this.doc.set(d);
      this.f = this.form(d);
      this.secret = '';
      this.error.set('');
    } catch (err) {
      this.error.set(errorMessage(err));
    }
  }

  async loadLog() {
    try {
      const params: Record<string, string> = { limit: String(this.logSize()), offset: String((this.logPage() - 1) * this.logSize()) };
      if (this.logStatus()) params['status'] = this.logStatus();
      const res = await firstValueFrom(this.http.get<{ items: LogRow[]; total: number }>(`${this.api}/api/v1/whatsapp-messages`, { params }));
      this.log.set(res.items);
      this.logTotal.set(res.total);
    } catch {
      /* the settings error already explains it */
    }
  }

  protected setTemplate(k: Kind, v: string) {
    this.f.templates = { ...this.f.templates, [k]: v.trim() || undefined };
  }

  protected async save() {
    const d = this.doc();
    if (!d) return;
    this.saving.set(true);
    this.error.set('');
    const templates = Object.fromEntries(Object.entries(this.f.templates).filter(([, v]) => !!v));
    try {
      const saved = await firstValueFrom(this.http.put<Settings>(`${this.api}/api/v1/whatsapp-settings`, {
        ...this.f, version: d.version, templates,
        senderId: this.f.senderId?.trim() || null, accountId: this.f.provider === 'twilio' ? this.f.accountId?.trim() || null : null,
        ...(this.secret.trim() ? { secret: this.secret.trim() } : {}),
      }));
      this.doc.set(saved);
      this.f = this.form(saved);
      this.secret = '';
      if (saved.enabled) this.toast.success('WhatsApp notifications are ON — guests will be offered updates');
      else this.toast.show('Saved, but WhatsApp is switched OFF: guests are not offered updates. Tick “On” and save to start.', 'info');
    } catch (err) {
      if (errorCode(err) === 'version_conflict') void this.load();
      this.error.set(errorMessage(err));
    } finally {
      this.saving.set(false);
    }
  }

  protected async test() {
    const phone = toE164(this.testPhone, this.f.defaultCountryCode);
    if (!phone) {
      this.toast.error('Enter your WhatsApp number, e.g. 0300 1234567 or +92 300 1234567.');
      return;
    }
    this.testing.set(true);
    try {
      const r = await firstValueFrom(this.http.post<{ ok: boolean; error: string | null }>(`${this.api}/api/v1/whatsapp-settings/test`, { phone }));
      if (r.ok && !this.doc()?.enabled) this.toast.show('Test worked — but WhatsApp is switched OFF, so guests won’t get anything until you turn it on.', 'info');
      else if (r.ok) this.toast.success(this.doc()?.provider === 'dev' ? 'Test logged on the server (developer preview)' : 'Test sent — check your WhatsApp');
      else this.toast.error(r.error ?? 'The test failed');
      await this.load();
    } catch (err) {
      this.toast.error(errorMessage(err));
    } finally {
      this.testing.set(false);
    }
  }

  protected when(iso: string) {
    return new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
  }
}
