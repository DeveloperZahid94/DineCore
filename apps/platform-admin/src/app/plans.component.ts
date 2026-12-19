import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { IconComponent, RevealDirective, SheetComponent, SpotlightDirective } from '@dinecore/ui';
import { ToastService, errorMessage, fieldErrors } from '@dinecore/web-core';
import { CURRENCIES, PlatformApi, money, type AppModule, type Plan } from './platform-api';
import { ModulesMatrixComponent } from './modules-matrix.component';

interface PlanForm {
  code: string; name: string; description: string; priceMonthly: string; priceYearly: string; currency: string;
  trialDays: number; maxBranches: number; maxTables: number; maxStaff: number; maxMediaMb: number; features: string; sortOrder: number; isActive: boolean;
  modules: string[];
}

/** Membership plans: what restaurants can buy, at what price and with which limits. */
@Component({
  selector: 'dc-plans',
  imports: [FormsModule, IconComponent, SheetComponent, SpotlightDirective, RevealDirective, ModulesMatrixComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="head">
      <p class="dc-muted">Four plans. You can change prices, limits and what each includes. Limits apply when a restaurant adds branches, tables or staff; existing ones are never removed. A paid plan keeps working for 7 days after it runs out, then new orders stop until it is renewed.</p>
    </div>

    <div class="grid">
      @for (p of plans(); track p.id; let i = $index) {
        <article class="dc-card plan" [class.retired]="!p.isActive" dcSpotlight dcReveal [dcRevealIndex]="i">
          <header>
            <div>
              <h3>{{ p.name }}</h3>
              <span class="dc-faint pa-mono">{{ p.code }}</span>
            </div>
            <span class="dc-badge" [class.dc-badge--success]="p.isActive">{{ p.isActive ? 'Active' : 'Retired' }}</span>
          </header>
          <div class="price">
            <strong>{{ isFree(p) ? 'Free' : fmt(p.priceMonthly, p.currency) }}</strong>@if (!isFree(p)) { <span>/ month</span> }
          </div>
          <p class="dc-faint yearly">
            @if (!isFree(p)) { {{ fmt(p.priceYearly, p.currency) }} / year }
            @if (p.trialDays) { {{ isFree(p) ? '' : ' · ' }}{{ p.trialDays }}-day trial }
          </p>
          @if (p.description) { <p class="desc">{{ p.description }}</p> }
          <ul class="limits">
            <li><dc-icon name="building" [size]="14" />{{ p.maxBranches }} branch{{ p.maxBranches === 1 ? '' : 'es' }}</li>
            <li><dc-icon name="chair" [size]="14" />{{ p.maxTables }} tables</li>
            <li><dc-icon name="users" [size]="14" />{{ p.maxStaff }} staff</li>
            <li><dc-icon name="image" [size]="14" />{{ p.maxMediaMb }} MB photos</li>
          </ul>
          <div class="mods">
            <span class="dc-faint">{{ p.modules.length }} of {{ optional().length }} modules</span>
            <span class="chips">@for (m of optional(); track m.code) {
              <span class="chip" [class.on]="p.modules.includes(m.code)" [title]="m.name + (p.modules.includes(m.code) ? ' included' : ' not included')">
                <dc-icon [name]="$any(m.icon)" [size]="13" />{{ m.name }}</span>
            }</span>
          </div>
          @if (p.features.length) {
            <ul class="features">@for (f of p.features; track f) { <li><dc-icon name="check" [size]="14" />{{ f }}</li> }</ul>
          }
          <footer>
            <span class="dc-faint"><dc-icon name="store" [size]="14" /> {{ p.tenants }} restaurant{{ p.tenants === 1 ? '' : 's' }}</span>
            <button class="dc-btn dc-btn--sm" type="button" (click)="edit(p)" [attr.aria-label]="'Edit ' + p.name"><dc-icon name="edit" [size]="14" />Edit</button>
          </footer>
        </article>
      }
    </div>

    @if (modules().length) {
      <dc-modules-matrix [plans]="plans()" [modules]="modules()" (changed)="changed.emit()" />
    }

    <dc-sheet [open]="!!form()" label="Edit plan" [wide]="true" [xl]="true" (closed)="form.set(null)">
      @if (form(); as f) {
        <form class="pa-sheet" (ngSubmit)="save(f)" #pf="ngForm">
          <header class="pa-head-inline"><h2>Edit {{ f.name }}</h2>
            <p class="dc-muted">Changes apply to new invoices; current paid periods are not re-priced.</p></header>
          <div class="dc-tabs pa-steps" role="tablist" aria-label="Plan parts">
            <button type="button" role="tab" [attr.aria-selected]="step() === 'plan'" (click)="step.set('plan')">
              <dc-icon name="layers" [size]="15" />Plan, prices &amp; limits
              @if (pf.invalid) { <span class="need" aria-label="needs attention"></span> }</button>
            <button type="button" role="tab" [attr.aria-selected]="step() === 'modules'" (click)="step.set('modules')">
              <dc-icon name="grid" [size]="15" />Modules &amp; card</button>
          </div>

          <div class="pa-step" role="tabpanel" [hidden]="step() !== 'plan'">
            <div class="pa-cols">
              <div class="pa-col">
                <div class="dc-form-grid">
                  <label class="dc-field"><span>Code</span>
                    <input class="dc-input pa-mono" name="code" [ngModel]="f.code" readonly /><small>Codes cannot change.</small>
                  </label>
                  <label class="dc-field"><span>Name</span><input class="dc-input" name="name" required minlength="2" maxlength="60" [(ngModel)]="f.name" /></label>
                </div>
                <label class="dc-field"><span>Short description</span><input class="dc-input" name="description" maxlength="300" [(ngModel)]="f.description" /></label>
                <div class="dc-form-grid">
                  <label class="dc-field"><span>Monthly price</span><input class="dc-input pa-mono" name="priceMonthly" required inputmode="decimal" pattern="\\d{1,10}(\\.\\d{1,2})?" [(ngModel)]="f.priceMonthly" [attr.aria-invalid]="!!errors()['priceMonthly']" /></label>
                  <label class="dc-field"><span>Yearly price</span><input class="dc-input pa-mono" name="priceYearly" required inputmode="decimal" pattern="\\d{1,10}(\\.\\d{1,2})?" [(ngModel)]="f.priceYearly" [attr.aria-invalid]="!!errors()['priceYearly']" /></label>
                </div>
              </div>
              <div class="pa-col">
                <div class="dc-form-grid three">
                  <label class="dc-field"><span>Currency</span><input class="dc-input pa-mono" name="currency" required pattern="[A-Z]{3}" maxlength="3" [(ngModel)]="f.currency" (ngModelChange)="f.currency = $event.toUpperCase()" list="pa-plan-currencies" />
                    <datalist id="pa-plan-currencies">@for (c of currencies; track c) { <option [value]="c"></option> }</datalist></label>
                  <label class="dc-field"><span>Free trial (days)</span><input class="dc-input" type="number" min="0" max="365" name="trialDays" [(ngModel)]="f.trialDays" /></label>
                  <label class="dc-field"><span>Display order</span><input class="dc-input" type="number" min="0" name="sortOrder" [(ngModel)]="f.sortOrder" /></label>
                  <label class="dc-field"><span>Max branches</span><input class="dc-input" type="number" min="1" name="maxBranches" required [(ngModel)]="f.maxBranches" /></label>
                  <label class="dc-field"><span>Max tables</span><input class="dc-input" type="number" min="1" name="maxTables" required [(ngModel)]="f.maxTables" /></label>
                  <label class="dc-field"><span>Max staff</span><input class="dc-input" type="number" min="1" name="maxStaff" required [(ngModel)]="f.maxStaff" /></label>
                  <label class="dc-field"><span>Photo storage (MB)</span><input class="dc-input" type="number" min="10" max="100000" name="maxMediaMb" required [(ngModel)]="f.maxMediaMb" /></label>
                </div>
                <label class="pa-switch"><input type="checkbox" role="switch" name="isActive" [(ngModel)]="f.isActive" />Available for new memberships</label>
              </div>
            </div>
          </div>

          <div class="pa-step" role="tabpanel" [hidden]="step() !== 'modules'">
            <div class="pa-cols">
              <fieldset class="modpick pa-span">
                <legend>Modules in this plan</legend>
                <p class="dc-faint">Core modules (ordering, kitchen, floor, cashier, menu, tables, staff, settings) are always included.</p>
                @for (m of optional(); track m.code) {
                  <label class="pick" [class.on]="f.modules.includes(m.code)">
                    <input type="checkbox" [name]="'mod-' + m.code" [checked]="f.modules.includes(m.code)" (change)="pick(f, m.code, $any($event.target).checked)" />
                    <dc-icon [name]="$any(m.icon)" [size]="16" />
                    <span><strong>{{ m.name }}</strong><small>{{ m.menu.join(' · ') }}</small></span>
                  </label>
                }
              </fieldset>
              <label class="dc-field pa-span"><span>Features shown on the plan card (one per line)</span>
                <textarea class="dc-textarea" name="features" rows="4" [(ngModel)]="f.features" placeholder="QR ordering&#10;Kitchen display"></textarea>
              </label>
            </div>
          </div>

          <div class="pa-sheet-foot">
            <button class="dc-btn dc-btn--ghost" type="button" (click)="form.set(null)">Cancel</button>
            <button class="dc-btn dc-btn--primary" type="submit" [disabled]="busy() || pf.invalid"><dc-icon name="save" [size]="16" />Save plan</button>
          </div>
        </form>
      }
    </dc-sheet>
  `,
  styles: `
    :host { display: flex; flex-direction: column; gap: var(--dc-space-4); }
    .head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--dc-space-3); p { margin: 0; max-width: 70ch; font-size: var(--dc-text-sm); } }
    .grid { display: grid; gap: var(--dc-space-4); grid-template-columns: repeat(auto-fill, minmax(min(260px, 100%), 1fr)); }
    .plan { display: flex; flex-direction: column; gap: var(--dc-space-3);
      &.retired { opacity: 0.7; }
      header { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; h3 { margin: 0; font-size: var(--dc-text-lg); } }
      .price { display: flex; align-items: baseline; gap: 6px; strong { font: 600 var(--dc-text-2xl) / 1 var(--dc-font-display); } span { color: var(--dc-text-muted); } }
      .yearly { margin: -6px 0 0; font-size: var(--dc-text-sm); }
      .desc { margin: 0; font-size: var(--dc-text-sm); color: var(--dc-text-muted); }
      ul { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 6px; font-size: var(--dc-text-sm);
        li { display: flex; align-items: center; gap: 8px; } dc-icon { color: var(--dc-brand-2); } }
      .limits { flex-direction: row; flex-wrap: wrap; gap: 6px 14px; color: var(--dc-text-muted); }
      footer { margin-top: auto; display: flex; align-items: center; justify-content: space-between; gap: 8px; padding-top: var(--dc-space-3); border-top: 1px solid var(--dc-border);
        span { display: inline-flex; align-items: center; gap: 6px; font-size: var(--dc-text-sm); } }
    }
    form.pa-sheet { gap: var(--dc-space-4); }
    .dc-form-grid.three { grid-template-columns: repeat(auto-fill, minmax(min(130px, 100%), 1fr)); }
    .mods { display: flex; flex-direction: column; gap: 6px; font-size: var(--dc-text-xs);
      .chips { display: flex; flex-wrap: wrap; gap: 4px; }
      .chip { display: inline-flex; align-items: center; gap: 4px; padding: 3px 8px; border-radius: 999px; border: 1px dashed var(--dc-border);
        color: var(--dc-text-faint); text-decoration: line-through;
        &.on { border-style: solid; border-color: color-mix(in oklab, var(--dc-brand) 45%, transparent); color: var(--dc-text); text-decoration: none;
          dc-icon { color: var(--dc-brand-2); } } } }
    .modpick { margin: 0; padding: 0; border: 0; display: grid; gap: 6px; grid-template-columns: repeat(auto-fill, minmax(min(210px, 100%), 1fr));
      legend { font-weight: 800; margin-bottom: 4px; } p { grid-column: 1 / -1; margin: 0 0 4px; font-size: var(--dc-text-xs); }
      .pick { display: flex; align-items: center; gap: 10px; min-height: 52px; padding: 8px 12px; border-radius: var(--dc-radius-md); cursor: pointer;
        border: 1px solid var(--dc-border); background: var(--dc-surface);
        input { width: 18px; height: 18px; accent-color: var(--dc-brand); flex: none; }
        span { display: flex; flex-direction: column; min-width: 0; small { color: var(--dc-text-faint); font-size: var(--dc-text-xs); } }
        &.on { border-color: color-mix(in oklab, var(--dc-brand) 55%, transparent); background: color-mix(in oklab, var(--dc-brand) 8%, var(--dc-surface)); } } }
  `,
})
export class PlansComponent {
  private readonly api = inject(PlatformApi);
  private readonly toast = inject(ToastService);
  readonly plans = input.required<Plan[]>();
  readonly changed = output<void>();

  protected readonly form = signal<PlanForm | null>(null);
  protected readonly busy = signal(false);
  protected readonly errors = signal<Record<string, string>>({});
  protected readonly modules = signal<AppModule[]>([]);
  protected readonly optional = computed(() => this.modules().filter((m) => !m.core));

  constructor() {
    this.api.modules().then((m) => this.modules.set(m)).catch((err) => this.toast.error(errorMessage(err)));
  }

  protected pick(f: PlanForm, code: string, on: boolean) {
    f.modules = on ? [...f.modules, code] : f.modules.filter((c) => c !== code);
  }

  /** Which part of the plan form is shown (all fields stay in the form). */
  protected readonly step = signal<'plan' | 'modules'>('plan');
  protected fmt = money;
  protected readonly currencies = CURRENCIES;
  protected isFree = (p: Plan) => Number(p.priceMonthly) === 0 && Number(p.priceYearly) === 0;

  protected edit(p: Plan) {
    this.errors.set({});
    this.step.set('plan');
    this.form.set({
      code: p.code, name: p.name, description: p.description, priceMonthly: p.priceMonthly, priceYearly: p.priceYearly,
      currency: p.currency, trialDays: p.trialDays, maxBranches: p.maxBranches, maxTables: p.maxTables, maxStaff: p.maxStaff,
      maxMediaMb: p.maxMediaMb, features: p.features.join('\n'), sortOrder: p.sortOrder, isActive: p.isActive, modules: [...p.modules],
    });
  }

  protected async save(f: PlanForm) {
    this.busy.set(true);
    this.errors.set({});
    try {
      await this.api.savePlan(f.code.trim().toLowerCase(), {
        name: f.name, description: f.description, priceMonthly: String(f.priceMonthly).trim(), priceYearly: String(f.priceYearly).trim(),
        currency: f.currency, trialDays: Number(f.trialDays), maxBranches: Number(f.maxBranches), maxTables: Number(f.maxTables),
        maxStaff: Number(f.maxStaff), maxMediaMb: Number(f.maxMediaMb), sortOrder: Number(f.sortOrder), isActive: f.isActive,
        features: f.features.split('\n').map((s) => s.trim()).filter(Boolean),
      });
      await this.api.setPlanModules(f.code.trim().toLowerCase(), f.modules);
      this.toast.success(`Plan "${f.name}" saved`);
      this.form.set(null);
      this.changed.emit();
    } catch (err) {
      this.errors.set(fieldErrors(err));
      if (Object.keys(this.errors()).length) this.step.set('plan');
      this.toast.error(errorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }
}
