import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { API_URL, BranchStore, ToastService, errorCode, errorMessage, fillTemplate, speak as say } from '@dinecore/web-core';
import { IconComponent } from '@dinecore/ui';
import { DEFAULT_VOICE, VOICE_LANGUAGES, renderAnnouncement, speak, speechAvailable, type VoiceSettings } from '../kitchen/voice';

const PLACEHOLDERS: { key: string; label: string }[] = [
  { key: '{order}', label: 'Order number' },
  { key: '{table}', label: 'Table' },
  { key: '{items}', label: 'Dishes' },
  { key: '{count}', label: 'Number of dishes' },
  { key: '{station}', label: 'Station' },
];

const PRESETS: { label: string; template: string; lang: string }[] = [
  { label: 'Standard', template: 'New order {order} for table {table}. {items}.', lang: 'en-US' },
  { label: 'Short', template: 'Table {table}, order {order}.', lang: 'en-US' },
  { label: 'By station', template: '{station}: table {table}, {items}.', lang: 'en-US' },
  { label: 'Roman Urdu', template: 'Naya order {order}, table {table}. {items}.', lang: 'en-IN' },
  { label: 'اردو', template: 'نیا آرڈر {order}، ٹیبل {table}۔ {items}', lang: 'ur-PK' },
];

interface GuestVoice { enabled: boolean; placed: string; ready: string; lang: string }
const GUEST_DEFAULT: GuestVoice = {
  enabled: true,
  placed: 'Thank you! Your order {order} has been sent to the kitchen. It will be ready in about {minutes} minutes.',
  ready: 'Good news! Your order {order} is ready and on its way to your table. You will receive it shortly.',
  lang: 'en-US',
};
const GUEST_PRESETS: { label: string; v: Omit<GuestVoice, 'enabled'> }[] = [
  { label: 'Friendly', v: GUEST_DEFAULT },
  { label: 'Short', v: { placed: 'Order {order} received. About {minutes} minutes.', ready: 'Your order is on its way!', lang: 'en-US' } },
  { label: 'Roman Urdu', v: { placed: 'Shukriya! Aap ka order {order} kitchen bhej diya gaya hai. Taqreeban {minutes} minute lagenge.',
                              ready: 'Aap ka order {order} tayyar hai aur aap ki table par aa raha hai.', lang: 'en-IN' } },
];
const GUEST_SAMPLE = { order: 42, table: '7', minutes: 15, restaurant: 'your restaurant' };

const SAMPLE = { order: 42, table: '7', station: 'Grill', dishes: [{ name: 'Chicken Karahi', quantity: 1 }, { name: 'Garlic Naan', quantity: 3 }] };

/** What the kitchen screens of this branch say aloud when a new order arrives. */
@Component({
  selector: 'dc-kitchen-voice-settings',
  imports: [FormsModule, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="split">
      <div class="stack">
      <form class="dc-card form" (ngSubmit)="save()">
        <h2><span class="dc-icon-tile dc-icon-tile--brand"><dc-icon name="chef" [size]="18" /></span>Kitchen voice</h2>
        <p class="dc-muted">When a new order arrives, the kitchen screen plays a chime and <strong>reads your message aloud</strong>.
          It uses the screen's own voice, so it works offline and nothing is sent anywhere. Applies to <strong>{{ branches.current()?.name }}</strong>.</p>

        <label class="onoff" [class.on]="v.enabled"><input type="checkbox" name="enabled" [(ngModel)]="v.enabled" />
          <span class="state">{{ v.enabled ? 'ON' : 'OFF' }}</span>
          <span>{{ v.enabled ? 'Read new orders aloud' : 'Chime only, no voice' }}</span></label>

        <div class="presets" role="group" aria-label="Ready-made messages">
          <span class="dc-faint">Start from:</span>
          @for (p of presets; track p.label) {
            <button type="button" class="dc-btn dc-btn--sm" (click)="usePreset(p)">{{ p.label }}</button>
          }
        </div>

        <label class="dc-field"><span>Message</span>
          <textarea #msg class="dc-input" name="template" rows="2" maxlength="200" [(ngModel)]="v.template" (ngModelChange)="touch()" required></textarea>
          <small>Tap to insert:
            @for (p of placeholders; track p.key) {
              <button type="button" class="ph" (click)="insert(msg, p.key)" [attr.aria-label]="'Insert ' + p.label"><code>{{ p.key }}</code> {{ p.label }}</button>
            }
          </small>
        </label>

        <div class="dc-form-grid">
          <label class="dc-field"><span>Language / accent</span>
            <select class="dc-select" name="lang" [(ngModel)]="v.lang" (ngModelChange)="touch()">
              @for (l of languages; track l.code) { <option [value]="l.code">{{ l.label }}{{ hasVoice(l.code) ? '' : ' (no voice on this device)' }}</option> }
            </select>
            <small>Each kitchen screen uses its own installed voices.</small>
          </label>
          <label class="dc-field"><span>Speed: {{ v.rate.toFixed(1) }}×</span>
            <input type="range" name="rate" min="0.5" max="1.5" step="0.1" [(ngModel)]="v.rate" (ngModelChange)="touch()" class="range" />
            <small>Slower is easier to hear in a noisy kitchen.</small>
          </label>
        </div>

        <div class="preview" aria-live="polite">
          <span class="dc-faint">Example</span>
          <p>“{{ preview() }}”</p>
          <button type="button" class="dc-btn" (click)="play()" [disabled]="!canSpeak"><dc-icon name="bell" [size]="15" />Play preview</button>
          @if (!canSpeak) { <small class="dc-faint">This browser can't speak; the kitchen screen still can if its browser supports it.</small> }
        </div>

        @if (error()) { <p class="dc-alert" role="alert">{{ error() }}</p> }
        <div class="actions">
          <button type="submit" class="dc-btn dc-btn--primary" [disabled]="saving() || !v.template.trim()"><dc-icon name="save" [size]="16" />{{ saving() ? 'Saving…' : 'Save' }}</button>
        </div>
      </form>

      <form class="dc-card form guest" (ngSubmit)="saveGuest()">
        <h2><span class="dc-icon-tile dc-icon-tile--success"><dc-icon name="user" [size]="18" /></span>Guest phone voice</h2>
        <p class="dc-muted">A soft, female voice on the guest's phone thanks them when they order, and tells them when the food is on its way.
          Guests can mute it in “My orders”.</p>

        <label class="onoff" [class.on]="g.enabled"><input type="checkbox" name="genabled" [(ngModel)]="g.enabled" />
          <span class="state">{{ g.enabled ? 'ON' : 'OFF' }}</span>
          <span>{{ g.enabled ? 'Speak to guests' : 'Silent on guests’ phones' }}</span></label>

        <div class="presets" role="group" aria-label="Ready-made guest messages">
          <span class="dc-faint">Start from:</span>
          @for (p of guestPresets; track p.label) { <button type="button" class="dc-btn dc-btn--sm" (click)="useGuestPreset(p.v)">{{ p.label }}</button> }
        </div>

        <label class="dc-field"><span>When the order is placed</span>
          <textarea class="dc-input" name="placed" rows="2" maxlength="200" [(ngModel)]="g.placed" required></textarea></label>
        <div class="row-play"><span class="dc-faint">“{{ guestText('placed') }}”</span>
          <button type="button" class="dc-btn dc-btn--sm" (click)="playGuest('placed')" [disabled]="!canSpeak"><dc-icon name="bell" [size]="14" />Play</button></div>

        <label class="dc-field"><span>When the food is on its way</span>
          <textarea class="dc-input" name="ready" rows="2" maxlength="200" [(ngModel)]="g.ready" required></textarea></label>
        <div class="row-play"><span class="dc-faint">“{{ guestText('ready') }}”</span>
          <button type="button" class="dc-btn dc-btn--sm" (click)="playGuest('ready')" [disabled]="!canSpeak"><dc-icon name="bell" [size]="14" />Play</button></div>
        <small class="dc-faint">Placeholders: <code>{{ '{order}' }}</code> <code>{{ '{table}' }}</code> <code>{{ '{minutes}' }}</code> <code>{{ '{restaurant}' }}</code></small>

        <label class="dc-field"><span>Language / accent</span>
          <select class="dc-select" name="glang" [(ngModel)]="g.lang">
            @for (l of languages; track l.code) { <option [value]="l.code">{{ l.label }}</option> }
          </select>
          <small>Guests hear it with their own phone's voice in this language.</small>
        </label>

        @if (guestError()) { <p class="dc-alert" role="alert">{{ guestError() }}</p> }
        <div class="actions">
          <button type="submit" class="dc-btn dc-btn--primary" [disabled]="saving() || !g.placed.trim() || !g.ready.trim()"><dc-icon name="save" [size]="16" />Save guest voice</button>
        </div>
      </form>
      </div>

      <aside class="dc-card how">
        <h3>On the kitchen screen</h3>
        <ol>
          <li>Open <strong>Kitchen</strong> and tap <strong>Sound off</strong> once, so it reads <strong>Sound + voice on</strong>. Browsers only allow sound after a tap.</li>
          <li>Turn the device volume up.</li>
          <li>Each new order plays the chime, then your message. An order for several stations is read once; with a station selected, only its dishes are read.</li>
        </ol>
        <p class="dc-faint small">Changes reach open kitchen screens straight away.</p>
      </aside>
    </div>
  `,
  styles: `
    .split { display: grid; gap: var(--dc-space-4); grid-template-columns: 1fr; align-items: start; }
    @media (min-width: 1100px) { .split { grid-template-columns: minmax(0, 1.6fr) minmax(260px, 1fr); } }
    .form { display: flex; flex-direction: column; gap: var(--dc-space-4); }
    .stack { display: flex; flex-direction: column; gap: var(--dc-space-4); min-width: 0; }
    h2 { display: flex; align-items: center; gap: 12px; font-size: var(--dc-text-xl); }
    h3 { font: 800 var(--dc-text-md) var(--dc-font-sans); margin-bottom: var(--dc-space-3); }
    .onoff { display: flex; align-items: center; gap: 12px; min-height: 52px; padding: 8px 14px; border-radius: var(--dc-radius-md); cursor: pointer; font-weight: 700;
      border: 1px solid var(--dc-border); background: var(--dc-surface);
      input { width: 22px; height: 22px; accent-color: var(--dc-success); }
      .state { padding: 2px 10px; border-radius: var(--dc-radius-pill); font-size: var(--dc-text-xs); letter-spacing: 0.08em; background: var(--dc-surface-3); }
      &.on { border-color: color-mix(in oklab, var(--dc-success) 45%, var(--dc-border)); .state { background: var(--dc-success); color: var(--dc-brand-ink); } } }
    .presets { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
    textarea { resize: vertical; min-height: 64px; padding-top: 10px; font-size: var(--dc-text-md); }
    small { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; }
    .ph { display: inline-flex; align-items: center; gap: 4px; min-height: 32px; padding: 0 8px; border-radius: 8px; border: 1px solid var(--dc-border);
      background: var(--dc-surface-2); color: var(--dc-text-muted); font-size: var(--dc-text-xs); cursor: pointer;
      code { color: var(--dc-brand-2); } &:hover { color: var(--dc-text); } }
    .range { width: 100%; min-height: 44px; accent-color: var(--dc-brand); }
    .preview { display: flex; flex-direction: column; align-items: flex-start; gap: 8px; padding: var(--dc-space-4); border-radius: var(--dc-radius-md);
      border: 1px dashed var(--dc-border-strong);
      p { font: 600 var(--dc-text-lg) / 1.4 var(--dc-font-display); } }
    .actions { display: flex; justify-content: flex-end; }
    .guest { border-color: color-mix(in oklab, var(--dc-success) 22%, var(--dc-border)); }
    .row-play { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-top: -8px; font-style: italic; font-size: var(--dc-text-sm); }
    code { font-size: 0.8em; padding: 1px 4px; border-radius: 4px; background: var(--dc-surface-3); color: var(--dc-brand-2); }
    .how ol { margin: 0; padding-left: 20px; display: flex; flex-direction: column; gap: 8px; color: var(--dc-text-muted); }
    .small { margin-top: var(--dc-space-3); font-size: var(--dc-text-xs); }
  `,
})
export class KitchenVoiceSettingsComponent {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly toast = inject(ToastService);
  protected readonly branches = inject(BranchStore);

  protected readonly placeholders = PLACEHOLDERS;
  protected readonly presets = PRESETS;
  protected readonly languages = VOICE_LANGUAGES;
  protected readonly canSpeak = speechAvailable();
  protected v: VoiceSettings = { ...DEFAULT_VOICE };
  protected g: GuestVoice = { ...GUEST_DEFAULT };
  protected readonly guestPresets = GUEST_PRESETS;
  protected readonly guestError = signal('');
  protected readonly saving = signal(false);
  protected readonly error = signal('');
  private readonly rev = signal(0); // bumps when the form changes, for the preview
  private readonly voices = signal<string[]>([]);
  protected readonly preview = computed(() => {
    this.rev();
    return renderAnnouncement(this.v.template || '…', SAMPLE);
  });

  constructor() {
    effect(() => {
      if (this.branches.currentId()) untracked(() => void this.load());
    });
    if (this.canSpeak) {
      const read = () => this.voices.set(window.speechSynthesis.getVoices().map((x) => x.lang));
      read();
      window.speechSynthesis.addEventListener('voiceschanged', read);
      inject(DestroyRef).onDestroy(() => window.speechSynthesis.removeEventListener('voiceschanged', read));
    }
  }

  private async load() {
    try {
      const doc = await firstValueFrom(this.http.get<VoiceSettings & { guest: GuestVoice }>(`${this.api}/api/v1/branches/${this.branches.currentId()}/kitchen-voice`));
      this.v = { ...doc };
      this.g = { ...(doc.guest ?? GUEST_DEFAULT) };
      this.v.rate = Number(this.v.rate);
      this.error.set('');
      this.touch();
    } catch (err) {
      this.error.set(errorMessage(err));
    }
  }

  protected touch() {
    this.rev.update((n) => n + 1);
  }

  protected hasVoice(code: string) {
    const list = this.voices();
    return !list.length || list.some((l) => l === code || l.startsWith(code.split('-')[0]));
  }

  protected usePreset(p: { template: string; lang: string }) {
    this.v.template = p.template;
    this.v.lang = p.lang;
    this.touch();
  }

  protected insert(el: HTMLTextAreaElement, key: string) {
    const at = el.selectionStart ?? this.v.template.length;
    const end = el.selectionEnd ?? at;
    this.v.template = (this.v.template.slice(0, at) + key + this.v.template.slice(end)).slice(0, 200);
    this.touch();
    queueMicrotask(() => {
      el.focus();
      el.setSelectionRange(at + key.length, at + key.length);
    });
  }

  protected useGuestPreset(p: Omit<GuestVoice, 'enabled'>) {
    this.g = { ...this.g, ...p };
  }

  protected guestText(kind: 'placed' | 'ready') {
    return fillTemplate(this.g[kind] || '…', GUEST_SAMPLE);
  }

  /** Same voice settings as the guest's phone: female voice, slightly slower and softer. */
  protected playGuest(kind: 'placed' | 'ready') {
    window.speechSynthesis?.cancel();
    say(this.guestText(kind), { lang: this.g.lang, rate: 0.95, pitch: 1.1, preferFemale: true });
  }

  protected async saveGuest() {
    this.saving.set(true);
    this.guestError.set('');
    try {
      const saved = await firstValueFrom(this.http.put<VoiceSettings & { guest: GuestVoice }>(
        `${this.api}/api/v1/branches/${this.branches.currentId()}/guest-voice`,
        { version: this.v.version, enabled: this.g.enabled, placed: this.g.placed.trim(), ready: this.g.ready.trim(), lang: this.g.lang },
      ));
      this.v = { ...saved, rate: Number(saved.rate) };
      this.g = { ...saved.guest };
      this.touch();
      this.toast.success(this.g.enabled ? 'Guest voice saved — new guests hear it straight away' : 'Saved: guests’ phones stay silent');
    } catch (err) {
      if (errorCode(err) === 'version_conflict') void this.load();
      this.guestError.set(errorMessage(err));
    } finally {
      this.saving.set(false);
    }
  }

  protected play() {
    window.speechSynthesis?.cancel();
    if (!speak(this.preview(), this.v.lang, this.v.rate)) this.toast.error('This browser cannot speak.');
  }

  protected async save() {
    this.saving.set(true);
    this.error.set('');
    try {
      const saved = await firstValueFrom(this.http.put<VoiceSettings>(`${this.api}/api/v1/branches/${this.branches.currentId()}/kitchen-voice`, {
        version: this.v.version, enabled: this.v.enabled, template: this.v.template.trim(), lang: this.v.lang, rate: Number(this.v.rate),
      }));
      this.v = { ...saved, rate: Number(saved.rate) };
      this.g = { ...((saved as VoiceSettings & { guest?: GuestVoice }).guest ?? this.g) };
      this.touch();
      this.toast.success(saved.enabled ? 'Kitchen voice saved — open kitchen screens use it now' : 'Saved: kitchen screens will only chime');
    } catch (err) {
      if (errorCode(err) === 'version_conflict') void this.load();
      this.error.set(errorMessage(err));
    } finally {
      this.saving.set(false);
    }
  }
}
