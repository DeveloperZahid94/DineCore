import { ChangeDetectionStrategy, Component, computed, effect, inject, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { toMinor } from '@dinecore/domain';
import type { GuestPayOption } from '@dinecore/contracts';
import { IconComponent, MoneyPipe, SheetComponent } from '@dinecore/ui';
import { errorMessage } from '@dinecore/web-core';
import { GuestStore } from '../../state/guest.store';
import { saveFile } from './bill-pdf';

/**
 * Pay online from the table: the restaurant's payment QR (Google Pay, JazzCash, Raast…)
 * and account details, the exact amount, then "I've paid". A cashier checks the money
 * arrived before the bill counts as paid. The phone showing the QR cannot scan itself,
 * so the QR can be saved as a picture to pick in the wallet app.
 */
@Component({
  selector: 'dc-pay-online-sheet',
  imports: [FormsModule, IconComponent, MoneyPipe, SheetComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dc-sheet [open]="open()" label="Pay online" (closed)="closed.emit()">
      <div class="pay" [class.dc-theme-light]="light()">
        @if (bill(); as b) {
          @if (b.status === 'paid') {
            <div class="done" role="status">
              <span class="ok"><dc-icon name="check" [size]="30" /></span>
              <h2>Payment confirmed</h2>
              <p>Thank you! Your bill {{ b.billNumber }} is paid.</p>
              <button type="button" class="primary" (click)="closed.emit()">Done</button>
            </div>
          } @else if (pending(); as c) {
            <div class="wait" role="status" aria-live="polite">
              <span class="spinner" aria-hidden="true"></span>
              <h2>Checking your payment</h2>
              <p>The restaurant is confirming <strong>{{ minor(c.amount) | money: currency() : locale() }}</strong> by {{ c.optionLabel }}{{ c.reference ? ' (' + c.reference + ')' : '' }}.
                This page updates by itself.</p>
              <button type="button" class="link" [disabled]="busy()" (click)="withdraw(c.id)">I haven't paid yet: cancel</button>
            </div>
          } @else {
            <h2>Pay online</h2>
            @if (lastRejected(); as r) {
              <p class="warn" role="alert"><dc-icon name="alert" [size]="16" /><span>Your last payment was not confirmed: {{ r.rejectReason }}. Check your app, then try again or pay a member of staff.</span></p>
            }

            @if (myShare(); as share) {
              <div class="what" role="radiogroup" aria-label="What to pay">
                <label [class.on]="payShare()"><input type="radio" name="what" [checked]="payShare()" (change)="payShare.set(true)" />
                  <span>Your share</span><strong>{{ minor(share.remaining) | money: currency() : locale() }}</strong></label>
                <label [class.on]="!payShare()"><input type="radio" name="what" [checked]="!payShare()" (change)="payShare.set(false)" />
                  <span>The whole bill</span><strong>{{ minor(b.remaining) | money: currency() : locale() }}</strong></label>
              </div>
            }

            @if (options().length > 1) {
              <div class="tabs" role="tablist" aria-label="Pay with">
                @for (o of options(); track o.id) {
                  <button type="button" role="tab" [attr.aria-selected]="o === choice()" (click)="optionId.set(o.id)">{{ o.label }}</button>
                }
              </div>
            }

            @if (choice(); as o) {
              <div class="amount">
                <span>Pay exactly</span>
                <strong>{{ dueMinor() | money: currency() : locale() }}</strong>
                <button type="button" class="copy" (click)="copy(plainAmount(), 'Amount')"><dc-icon name="copy" [size]="14" />Copy</button>
              </div>
              @if (o.qrUrl) {
                <figure class="qr">
                  <img [src]="o.qrUrl" [alt]="'Payment QR code for ' + o.label" crossorigin="anonymous" />
                  <figcaption>Scan with {{ o.label }} from another phone, or save the picture and choose it in your app (Scan → Gallery).</figcaption>
                  <button type="button" class="secondary" [disabled]="saving()" (click)="saveQr(o)"><dc-icon name="download" [size]="16" />{{ saving() ? 'Saving…' : 'Save QR picture' }}</button>
                </figure>
              }
              @if (o.accountNumber || o.accountTitle) {
                <dl class="acct">
                  @if (o.accountTitle) { <div><dt>Account title</dt><dd>{{ o.accountTitle }}</dd></div> }
                  @if (o.accountNumber) {
                    <div><dt>{{ o.label }} number</dt><dd><span class="mono">{{ o.accountNumber }}</span>
                      <button type="button" class="copy" (click)="copy(o.accountNumber, 'Number')"><dc-icon name="copy" [size]="14" />Copy</button></dd></div>
                  }
                </dl>
              }
              @if (o.instructions) { <p class="note"><dc-icon name="info" [size]="14" />{{ o.instructions }}</p> }
              <p class="copied" role="status" aria-live="polite">{{ notice() }}</p>

              <form class="claim" (ngSubmit)="claim(o)">
                <label class="field"><span>Transaction ID (optional)</span>
                  <input name="ref" maxlength="60" autocomplete="off" [ngModel]="reference()" (ngModelChange)="reference.set($event)" placeholder="Helps the cashier find your payment" /></label>
                @if (error()) { <p class="err" role="alert">{{ error() }}</p> }
                <button type="submit" class="primary" [disabled]="busy()"><dc-icon name="check" [size]="18" />{{ busy() ? 'Sending…' : "I've paid" }}</button>
                <p class="fine">Only tap this after paying. The restaurant confirms it before your bill is marked paid.</p>
              </form>
            }
          }
        }
      </div>
    </dc-sheet>
  `,
  styles: `
    .pay { display: flex; flex-direction: column; gap: 14px; padding: 28px var(--dc-gutter) 24px; color: var(--dc-text); background: var(--dc-bg-raised); }
    h2 { margin: 0; padding-right: 44px; font: 600 var(--dc-text-xl) var(--dc-font-display); }
    .warn { display: flex; gap: 8px; margin: 0; padding: 10px 12px; border-radius: var(--dc-radius-md); font-size: var(--dc-text-sm);
      background: color-mix(in oklab, var(--dc-warning) 14%, transparent); border: 1px solid color-mix(in oklab, var(--dc-warning) 40%, transparent);
      dc-icon { flex: none; color: var(--dc-warning); margin-top: 2px; } }
    .what { display: grid; grid-template-columns: 1fr 1fr; gap: 8px;
      label { display: grid; gap: 2px; min-height: 56px; padding: 10px 12px; border-radius: var(--dc-radius-md); border: 1px solid var(--dc-border-strong); cursor: pointer;
        font-size: var(--dc-text-sm); input { position: absolute; opacity: 0; pointer-events: none; } }
      label.on { border-color: var(--dc-brand); box-shadow: 0 0 0 1px var(--dc-brand); }
      label:has(input:focus-visible) { outline: 2px solid var(--dc-brand); outline-offset: 2px; } }
    .tabs { display: flex; gap: 6px; flex-wrap: wrap;
      button { min-height: 44px; padding: 0 16px; border-radius: 999px; border: 1px solid var(--dc-border-strong); background: none; color: var(--dc-text); font-weight: 700; cursor: pointer; }
      button[aria-selected='true'] { background: var(--dc-brand); color: var(--dc-brand-ink); border-color: transparent; } }
    .amount { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 12px 14px; border-radius: var(--dc-radius-md); background: var(--dc-surface-2);
      span { font-size: var(--dc-text-sm); color: var(--dc-text-muted); }
      strong { font: 700 1.5rem var(--dc-font-display); color: var(--dc-brand-2); font-variant-numeric: tabular-nums; margin-right: auto; } }
    .qr { margin: 0; display: grid; justify-items: center; gap: 10px; text-align: center;
      img { width: min(260px, 72vw); aspect-ratio: 1; object-fit: contain; padding: 12px; border-radius: 18px; background: #fff; box-shadow: var(--dc-shadow-md); }
      figcaption { font-size: var(--dc-text-xs); color: var(--dc-text-muted); max-width: 320px; } }
    .acct { margin: 0; display: grid; gap: 8px;
      div { display: flex; justify-content: space-between; align-items: center; gap: 10px; padding: 8px 0; border-bottom: 1px solid var(--dc-border); }
      dt { font-size: var(--dc-text-xs); color: var(--dc-text-muted); } dd { margin: 0; display: flex; align-items: center; gap: 8px; font-weight: 700; } }
    .mono { font-variant-numeric: tabular-nums; letter-spacing: 0.02em; }
    .copy { display: inline-flex; align-items: center; gap: 4px; min-height: 36px; padding: 0 10px; border-radius: 999px; border: 1px solid var(--dc-border-strong);
      background: none; color: var(--dc-text); font-size: var(--dc-text-xs); font-weight: 700; cursor: pointer; }
    .copied { min-height: 1.2em; margin: -6px 0 0; text-align: center; font-size: var(--dc-text-xs); font-weight: 700; color: var(--dc-success); }
    .note { display: flex; gap: 6px; margin: 0; font-size: var(--dc-text-sm); color: var(--dc-text-muted); dc-icon { flex: none; margin-top: 3px; } }
    .claim { display: grid; gap: 10px; margin-top: 4px; }
    .field { display: grid; gap: 6px; font-size: var(--dc-text-xs); font-weight: 700; color: var(--dc-text-muted);
      input { min-height: 48px; padding: 0 14px; border-radius: var(--dc-radius-md); border: 1px solid var(--dc-border-strong); background: var(--dc-field); color: var(--dc-text); font: inherit; font-size: var(--dc-text-md); } }
    .primary, .secondary { display: inline-flex; align-items: center; justify-content: center; gap: 8px; min-height: 52px; padding: 0 20px; border-radius: 999px; font-weight: 800; cursor: pointer; }
    .primary { border: 0; background: var(--dc-gradient); color: var(--dc-brand-ink); box-shadow: var(--dc-glow); }
    .secondary { min-height: 44px; border: 1px solid var(--dc-border-strong); background: var(--dc-surface-2); color: var(--dc-text); }
    .primary:disabled, .secondary:disabled { opacity: 0.6; cursor: default; }
    .fine { margin: 0; text-align: center; font-size: var(--dc-text-xs); color: var(--dc-text-faint); }
    .err { margin: 0; color: var(--dc-danger); font-size: var(--dc-text-sm); }
    .wait, .done { display: grid; justify-items: center; gap: 12px; padding: 16px 0; text-align: center; h2 { padding: 0; } p { margin: 0; color: var(--dc-text-muted); } }
    .ok { display: grid; place-items: center; width: 64px; height: 64px; border-radius: 50%; background: color-mix(in oklab, var(--dc-success) 20%, transparent); color: var(--dc-success); }
    .spinner { width: 44px; height: 44px; border-radius: 50%; border: 4px solid var(--dc-border-strong); border-top-color: var(--dc-brand); animation: spin 0.9s linear infinite; }
    .link { min-height: 44px; border: 0; background: none; color: var(--dc-text-muted); text-decoration: underline; font: inherit; cursor: pointer; }
    @keyframes spin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .spinner { animation-duration: 3s; } }
  `,
})
export class PayOnlineSheetComponent {
  private readonly guest = inject(GuestStore);
  readonly open = input(false);
  readonly currency = input.required<string>();
  readonly locale = input('en');
  /** The guest menu's light mode. */
  readonly light = input(false);
  readonly closed = output<void>();

  protected readonly minor = toMinor;
  protected readonly bill = computed(() => this.guest.session()?.bill ?? null);
  protected readonly options = computed(() => this.guest.session()?.onlinePay?.options ?? []);
  protected readonly claims = computed(() => this.guest.session()?.onlinePay?.claims ?? []);
  protected readonly pending = computed(() => this.claims().find((c) => c.status === 'pending') ?? null);
  /** The newest claim, if the restaurant turned it down. */
  protected readonly lastRejected = computed(() => (this.claims()[0]?.status === 'rejected' ? this.claims()[0] : null));
  protected readonly optionId = signal<string | null>(null);
  protected readonly choice = computed(() => this.options().find((o) => o.id === this.optionId()) ?? this.options()[0] ?? null);
  /** On a split bill, this phone's own share (if it still owes). */
  protected readonly myShare = computed(() => this.bill()?.parts?.find((p) => p.mine && p.status === 'open') ?? null);
  protected readonly payShare = signal(true);
  protected readonly dueMinor = computed(() => {
    const share = this.myShare();
    const b = this.bill();
    if (!b) return 0;
    return toMinor(share && this.payShare() ? share.remaining : b.remaining);
  });
  protected readonly reference = signal('');
  protected readonly busy = signal(false);
  protected readonly saving = signal(false);
  protected readonly error = signal('');
  /** "Number copied" and the like. */
  protected readonly notice = signal('');

  constructor() {
    // Fresh each time it opens.
    effect(() => {
      if (!this.open()) return;
      this.error.set('');
      this.reference.set('');
    });
  }

  protected plainAmount() {
    return (this.dueMinor() / 100).toFixed(2).replace(/\.00$/, '');
  }

  protected async copy(text: string | null, what: string) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      this.error.set('');
      this.flash(`${what} copied`);
    } catch {
      this.flash(`Could not copy. ${what}: ${text}`);
    }
  }

  private flashTimer?: ReturnType<typeof setTimeout>;
  private flash(text: string) {
    this.notice.set(text);
    clearTimeout(this.flashTimer);
    this.flashTimer = setTimeout(() => this.notice.set(''), 2500);
  }

  protected async claim(o: GuestPayOption) {
    this.busy.set(true);
    this.error.set('');
    try {
      const share = this.myShare();
      await this.guest.payClaim(o.id, share && this.payShare() ? share.id : null, this.reference().trim() || null);
    } catch (err) {
      this.error.set(errorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }

  protected async withdraw(id: string) {
    this.busy.set(true);
    try {
      await this.guest.withdrawPayClaim(id);
    } catch (err) {
      this.error.set(errorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }

  /** The QR as a PNG (wallet apps read PNG from the gallery), with a white border so it scans. */
  protected async saveQr(o: GuestPayOption) {
    if (!o.qrUrl) return;
    this.saving.set(true);
    try {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.src = o.qrUrl;
      await img.decode();
      const pad = Math.round(Math.max(img.naturalWidth, img.naturalHeight) * 0.08);
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth + pad * 2;
      canvas.height = img.naturalHeight + pad * 2;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('no canvas');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, pad, pad);
      const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/png'));
      if (!blob) throw new Error('no picture');
      const file = new File([blob], `pay-${o.label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.png`, { type: 'image/png' });
      if (navigator.canShare?.({ files: [file] })) await navigator.share({ files: [file], title: `${o.label} QR` }).catch(() => undefined);
      else saveFile(file);
    } catch {
      window.open(o.qrUrl, '_blank', 'noopener');
    } finally {
      this.saving.set(false);
    }
  }
}
