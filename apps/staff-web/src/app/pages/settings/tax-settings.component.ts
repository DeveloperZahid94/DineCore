import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, OnInit, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { formatMoney } from '@dinecore/domain';
import { API_URL, ToastService, errorCode, errorMessage } from '@dinecore/web-core';
import { IconComponent } from '@dinecore/ui';

interface Rule { name: string; kind: 'tax' | 'charge'; rate: string; appliesToCharges: boolean; isActive: boolean }
interface ChargeLine { name: string; kind: 'tax' | 'charge'; rate: string; amount: string; included: boolean }
interface TaxDoc {
  version: number; currency: string; pricesIncludeTax: boolean;
  registrationLabel: string | null; registrationNumber: string | null;
  rules: Rule[];
  example: { subtotal: string; total: string; charges: ChargeLine[] };
}

const PRESETS: { label: string; rule: Rule }[] = [
  { label: 'GST', rule: { name: 'GST', kind: 'tax', rate: '16', appliesToCharges: true, isActive: true } },
  { label: 'VAT', rule: { name: 'VAT', kind: 'tax', rate: '5', appliesToCharges: true, isActive: true } },
  { label: 'Provincial tax', rule: { name: 'Provincial sales tax', kind: 'tax', rate: '5', appliesToCharges: false, isActive: true } },
  { label: 'Service charge', rule: { name: 'Service charge', kind: 'charge', rate: '10', appliesToCharges: false, isActive: true } },
  { label: 'Packaging', rule: { name: 'Packaging', kind: 'charge', rate: '2', appliesToCharges: false, isActive: true } },
];

/** "16" / "7.5" / "12.125" -> thousandths of a percent (16000 / 7500 / 12125): integer maths only. */
const milli = (rate: string) => {
  const [i, f = ''] = rate.trim().split('.');
  return /^\d{1,3}$/.test(i) && /^\d{0,3}$/.test(f) ? Number(i) * 1000 + Number(f.padEnd(3, '0')) : NaN;
};

/**
 * Restaurant-wide taxes & charges: set once, applied to every bill in every
 * branch. The preview uses the same rules as the server, in whole minor units;
 * the server always calculates the real bill.
 */
@Component({
  selector: 'dc-tax-settings',
  imports: [FormsModule, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (doc(); as d) {
      <div class="split">
        <form class="dc-card form" (ngSubmit)="save()">
          <h2><span class="dc-icon-tile dc-icon-tile--success"><dc-icon name="percent" [size]="18" /></span>Taxes &amp; charges</h2>
          <p class="dc-muted intro">Set these once. They are added to <strong>every bill in every branch</strong>, itemised on the guest’s phone and the receipt.
            Bills already issued keep the taxes they were issued with.</p>

          <ol class="rules" aria-label="Taxes and charges">
            @for (r of rules(); track $index; let i = $index) {
              <li class="rule" [class.off]="!r.isActive">
                <div class="seg" role="group" [attr.aria-label]="'Type of line ' + (i + 1)">
                  <button type="button" [attr.aria-pressed]="r.kind === 'tax'" (click)="patch(i, { kind: 'tax' })">Tax</button>
                  <button type="button" [attr.aria-pressed]="r.kind === 'charge'" (click)="patch(i, { kind: 'charge', appliesToCharges: false })">Charge</button>
                </div>
                <label class="dc-field name"><span>Name</span>
                  <input class="dc-input" [name]="'n' + i" [ngModel]="r.name" (ngModelChange)="patch(i, { name: $event })" maxlength="40" required
                    [placeholder]="r.kind === 'tax' ? 'GST, VAT, PST…' : 'Service charge, packaging…'" />
                </label>
                <label class="dc-field rate"><span>Rate %</span>
                  <input class="dc-input" [name]="'r' + i" inputmode="decimal" [ngModel]="r.rate" (ngModelChange)="patch(i, { rate: $event })"
                    [attr.aria-invalid]="isNaN(milli(r.rate)) || milli(r.rate) > 100000 ? 'true' : null" />
                </label>
                <div class="opts">
                  @if (r.kind === 'tax') {
                    <label class="dc-check"><input type="checkbox" [name]="'c' + i" [ngModel]="r.appliesToCharges" (ngModelChange)="patch(i, { appliesToCharges: $event })" />Also on charges</label>
                  }
                  <label class="dc-check"><input type="checkbox" [name]="'a' + i" [ngModel]="r.isActive" (ngModelChange)="patch(i, { isActive: $event })" />Active</label>
                  <button type="button" class="dc-btn dc-btn--ghost dc-btn--icon" [attr.aria-label]="'Remove ' + (r.name || 'line')" (click)="remove(i)"><dc-icon name="trash" [size]="16" /></button>
                </div>
              </li>
            } @empty {
              <li class="dc-faint empty">No taxes or charges: guests pay exactly the menu prices.</li>
            }
          </ol>

          <div class="add">
            <span class="dc-faint">Add:</span>
            @for (p of presets; track p.label) {
              <button type="button" class="dc-btn dc-btn--sm" [disabled]="rules().length >= 12" (click)="add(p.rule)"><dc-icon name="plus" [size]="14" />{{ p.label }}</button>
            }
            <button type="button" class="dc-btn dc-btn--sm dc-btn--ghost" [disabled]="rules().length >= 12" (click)="add({ name: '', kind: 'tax', rate: '0', appliesToCharges: false, isActive: true })">Custom</button>
          </div>

          <label class="dc-check switch"><input type="checkbox" name="incl" [ngModel]="incl()" (ngModelChange)="incl.set($event)" />
            <span><strong>Menu prices already include taxes</strong><br /><small class="dc-faint">Taxes are shown as “incl.” on the bill instead of being added. Charges are always added.</small></span>
          </label>

          <div class="dc-form-grid">
            <label class="dc-field"><span>Tax number label</span>
              <input class="dc-input" name="regLabel" [(ngModel)]="regLabel" maxlength="30" placeholder="GST No., NTN, VAT Reg. No." /></label>
            <label class="dc-field"><span>Tax registration number</span>
              <input class="dc-input" name="regNumber" [(ngModel)]="regNumber" maxlength="50" placeholder="Printed on every bill" /></label>
          </div>

          @if (error()) { <p class="dc-alert" role="alert">{{ error() }}</p> }
          <div class="actions"><button type="submit" class="dc-btn dc-btn--primary" [disabled]="saving() || !valid()"><dc-icon name="save" [size]="16" />{{ saving() ? 'Saving…' : 'Save taxes' }}</button></div>
        </form>

        <aside class="dc-card receipt" aria-label="Example bill">
          <p class="dc-faint cap"><dc-icon name="receipt" [size]="14" />Example bill</p>
          <dl>
            <div><dt>Food subtotal</dt><dd>{{ money(preview().sub) }}</dd></div>
            @for (l of preview().lines; track $index) {
              <div [class.incl]="l.included"><dt>{{ l.name }} ({{ l.rate }}%){{ l.included ? ' incl.' : '' }}</dt><dd>{{ money(l.amount) }}</dd></div>
            }
            <div class="total"><dt>Guest pays</dt><dd>{{ money(preview().total) }}</dd></div>
          </dl>
          <p class="dc-faint">Preview of your unsaved changes. Every real bill is calculated by the server.</p>
        </aside>
      </div>
    } @else if (failed()) {
      <p class="dc-alert" role="alert">The tax settings could not be loaded. <button type="button" class="dc-btn dc-btn--sm" (click)="load()">Try again</button></p>
    } @else {
      <div class="dc-skeleton" style="height: 360px"></div>
    }
  `,
  styleUrl: './settings.page.scss',
  styles: `
    .intro { font-size: var(--dc-text-sm); }
    .rules { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 10px; }
    .rule { display: grid; gap: 10px; align-items: end; padding: 12px; border-radius: var(--dc-radius-md);
      border: 1px solid var(--dc-border); background: var(--dc-glass); box-shadow: var(--dc-highlight);
      grid-template-columns: 1fr; &.off { opacity: 0.6; } }
    .seg { display: inline-flex; border: 1px solid var(--dc-border); border-radius: 999px; padding: 3px; width: max-content;
      button { min-height: 38px; padding: 0 14px; border: 0; border-radius: 999px; background: transparent; color: var(--dc-text-muted); font-weight: 700; cursor: pointer; }
      button[aria-pressed='true'] { background: var(--dc-brand); color: var(--dc-brand-ink); } }
    .opts { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; min-height: 44px; }
    .empty { padding: 12px; }
    .add { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .switch { align-items: flex-start; }
    .incl dt, .incl dd { color: var(--dc-text-muted); font-weight: 500; }
    @media (min-width: 760px) { .rule { grid-template-columns: auto minmax(140px, 1fr) 110px auto; } }
  `,
})
export class TaxSettingsComponent implements OnInit {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly toast = inject(ToastService);

  protected readonly presets = PRESETS;
  protected readonly milli = milli;
  protected readonly isNaN = Number.isNaN;
  protected readonly doc = signal<TaxDoc | null>(null);
  protected readonly failed = signal(false);
  protected readonly rules = signal<Rule[]>([]);
  protected readonly incl = signal(false);
  protected regLabel = '';
  protected regNumber = '';
  protected readonly saving = signal(false);
  protected readonly error = signal('');

  protected readonly valid = computed(() => {
    const names = this.rules().map((r) => r.name.trim().toLowerCase());
    return (
      new Set(names).size === names.length &&
      this.rules().every((r) => r.name.trim() && !Number.isNaN(milli(r.rate)) && milli(r.rate) <= 100000)
    );
  });

  /** Same maths as app._compute_charges, on a 1,000.00 subtotal, in minor units. */
  protected readonly preview = computed(() => {
    const sub = 100000;
    const active = this.rules().filter((r) => r.isActive && !Number.isNaN(milli(r.rate)));
    const lines: { name: string; rate: string; amount: number; included: boolean }[] = [];
    let charges = 0;
    for (const r of active.filter((x) => x.kind === 'charge')) {
      const amount = Math.round((sub * milli(r.rate)) / 100000);
      charges += amount;
      lines.push({ name: r.name || 'Charge', rate: r.rate, amount, included: false });
    }
    const taxes = active.filter((x) => x.kind === 'tax');
    const rsum = taxes.reduce((s, r) => s + milli(r.rate), 0);
    let added = 0;
    for (const r of taxes) {
      const onItems = this.incl() ? Math.round((sub * milli(r.rate)) / (100000 + rsum)) : Math.round((sub * milli(r.rate)) / 100000);
      const onCharges = r.appliesToCharges ? Math.round((charges * milli(r.rate)) / 100000) : 0;
      added += this.incl() ? onCharges : onItems + onCharges;
      lines.push({ name: r.name || 'Tax', rate: r.rate, amount: onItems + onCharges, included: this.incl() && onCharges === 0 });
    }
    return { sub, lines, total: sub + charges + added };
  });

  async ngOnInit() {
    await this.load();
  }

  protected async load() {
    this.failed.set(false);
    try {
      this.apply(await firstValueFrom(this.http.get<TaxDoc>(`${this.api}/api/v1/tax-settings`)));
    } catch {
      this.failed.set(true);
    }
  }

  private apply(d: TaxDoc) {
    this.doc.set(d);
    this.rules.set(d.rules.map((r) => ({ name: r.name, kind: r.kind, rate: String(Number(r.rate)), appliesToCharges: r.appliesToCharges, isActive: r.isActive })));
    this.incl.set(d.pricesIncludeTax);
    this.regLabel = d.registrationLabel ?? '';
    this.regNumber = d.registrationNumber ?? '';
  }

  protected money(minor: number) {
    return formatMoney(minor, this.doc()?.currency ?? 'USD');
  }

  protected patch(i: number, change: Partial<Rule>) {
    this.rules.update((rs) => rs.map((r, j) => (j === i ? { ...r, ...change } : r)));
  }
  protected add(rule: Rule) {
    let name = rule.name;
    const taken = new Set(this.rules().map((r) => r.name.toLowerCase()));
    for (let n = 2; name && taken.has(name.toLowerCase()); n++) name = `${rule.name} ${n}`;
    this.rules.update((rs) => [...rs, { ...rule, name }]);
  }
  protected remove(i: number) {
    this.rules.update((rs) => rs.filter((_, j) => j !== i));
  }

  protected async save() {
    const d = this.doc();
    if (!d || !this.valid()) return;
    this.saving.set(true);
    this.error.set('');
    try {
      const saved = await firstValueFrom(
        this.http.put<TaxDoc>(`${this.api}/api/v1/tax-settings`, {
          version: d.version,
          pricesIncludeTax: this.incl(),
          registrationLabel: this.regLabel.trim() || null,
          registrationNumber: this.regNumber.trim() || null,
          rules: this.rules().map((r) => ({ ...r, name: r.name.trim(), rate: r.rate.trim() })),
        }),
      );
      this.apply(saved);
      this.toast.success('Taxes saved. New bills in every branch use them.');
    } catch (err) {
      if (errorCode(err) === 'version_conflict') {
        this.toast.error('Someone else changed the taxes. Showing the latest version.');
        await this.load();
      } else {
        this.error.set(errorMessage(err));
      }
    } finally {
      this.saving.set(false);
    }
  }
}
