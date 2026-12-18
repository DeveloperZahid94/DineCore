import { ChangeDetectionStrategy, Component, OnInit, computed, inject, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { IconComponent, ThemePickerComponent } from '@dinecore/ui';
import { DEFAULT_THEME, type RestaurantThemeId } from '@dinecore/contracts';
import { ToastService, errorMessage, fieldErrors } from '@dinecore/web-core';
import { CredentialsCardComponent } from './credentials-card.component';
import { PlatformApi, money, type Credentials, type Plan } from './platform-api';

const slugify = (s: string) =>
  s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50);

/** Onboard a restaurant: tenant + owner (temporary password) + first branch. */
@Component({
  selector: 'dc-new-tenant',
  imports: [FormsModule, IconComponent, ThemePickerComponent, CredentialsCardComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="pa-sheet">
      <header>
        <span class="dc-icon-tile dc-icon-tile--brand dc-icon-tile--lg"><dc-icon name="store" [size]="22" /></span>
        <h2>{{ result() ? 'Restaurant created' : 'New restaurant' }}</h2>
        <p class="dc-muted">{{ result() ? 'Share these login details with the owner.' : 'Creates the restaurant, its first branch and the owner account with a temporary password.' }}</p>
      </header>

      @if (result(); as r) {
        <dc-credentials-card [credentials]="r.credentials" [restaurant]="r.name" [emailed]="r.emailed" title="Owner login details" />
        <div class="pa-row pa-row--end">
          <button class="dc-btn" type="button" (click)="reset()"><dc-icon name="plus" [size]="16" />Create another</button>
          <button class="dc-btn dc-btn--primary" type="button" (click)="openTenant.emit(r.tenantId)"><dc-icon name="arrowRight" [size]="16" />Open restaurant</button>
        </div>
      } @else {
        <form (ngSubmit)="submit()" #f="ngForm">
          <fieldset class="pa-section">
            <legend class="pa-h"><dc-icon name="store" [size]="16" />Restaurant</legend>
            <div class="dc-form-grid">
              <label class="dc-field"><span>Restaurant name</span>
                <input class="dc-input" name="restaurantName" required minlength="2" maxlength="120" [(ngModel)]="m.restaurantName"
                       (ngModelChange)="onName($event)" [attr.aria-invalid]="!!errors()['restaurantName']" />
                @if (errors()['restaurantName']; as e) { <span class="dc-error">{{ e }}</span> }
              </label>
              <label class="dc-field"><span>Web address</span>
                <input class="dc-input pa-mono" name="slug" required pattern="[a-z0-9][a-z0-9-]{1,48}[a-z0-9]" [(ngModel)]="m.slug"
                       (ngModelChange)="slugEdited = true" [attr.aria-invalid]="!!errors()['slug']" />
                <small>Lowercase letters, numbers and hyphens.</small>
                @if (errors()['slug']; as e) { <span class="dc-error">{{ e }}</span> }
              </label>
              <label class="dc-field"><span>Currency</span>
                <input class="dc-input pa-mono" name="currency" required pattern="[A-Z]{3}" maxlength="3" [(ngModel)]="m.currency"
                       (ngModelChange)="m.currency = $event.toUpperCase()" list="pa-currencies" />
                <datalist id="pa-currencies">@for (c of currencies; track c) { <option [value]="c"></option> }</datalist>
              </label>
              <label class="dc-field"><span>Time zone</span>
                <input class="dc-input" name="timezone" required [(ngModel)]="m.timezone" list="pa-zones" />
                <datalist id="pa-zones">@for (z of zones; track z) { <option [value]="z"></option> }</datalist>
              </label>
              <label class="dc-field"><span>First branch</span>
                <input class="dc-input" name="branchName" required minlength="2" maxlength="120" [(ngModel)]="m.branchName" />
              </label>
            </div>
          </fieldset>

          <fieldset class="pa-section">
            <legend class="pa-h"><dc-icon name="user" [size]="16" />Owner</legend>
            <div class="dc-form-grid">
              <label class="dc-field"><span>Full name</span>
                <input class="dc-input" name="ownerName" required maxlength="120" [(ngModel)]="m.ownerName" autocomplete="off" />
              </label>
              <label class="dc-field"><span>Email (sign-in)</span>
                <input class="dc-input" type="email" name="ownerEmail" required [(ngModel)]="m.ownerEmail" autocomplete="off"
                       [attr.aria-invalid]="!!errors()['ownerEmail']" />
                @if (errors()['ownerEmail']; as e) { <span class="dc-error">{{ e }}</span> }
              </label>
            </div>
            <label class="dc-check"><input type="checkbox" name="sendEmail" [(ngModel)]="m.sendEmail" />Email the login details to the owner</label>
          </fieldset>

          <fieldset class="pa-section">
            <legend class="pa-h"><dc-icon name="layers" [size]="16" />Membership</legend>
            <div class="dc-form-grid">
              <label class="dc-field"><span>Plan</span>
                <select class="dc-select" name="planCode" required [(ngModel)]="m.planCode">
                  @for (p of activePlans(); track p.code) { <option [value]="p.code">{{ planLabel(p) }}</option> }
                </select>
              </label>
              <label class="dc-field"><span>Billing cycle</span>
                <select class="dc-select" name="billingCycle" [(ngModel)]="m.billingCycle">
                  <option value="monthly">Monthly</option><option value="yearly">Yearly</option>
                </select>
              </label>
              <label class="dc-field"><span>Billing email (optional)</span>
                <input class="dc-input" type="email" name="billingEmail" [(ngModel)]="m.billingEmail" placeholder="Defaults to the owner" />
              </label>
            </div>
            @if (selectedPlan(); as p) {
              <p class="pa-small">{{ p.trialDays ? p.trialDays + '-day free trial, then ' : '' }}{{ price(p) }}. Invoices are created from the Billing tab.</p>
            }
          </fieldset>

          <fieldset class="pa-section">
            <legend class="pa-h"><dc-icon name="palette" [size]="16" />Look</legend>
            <dc-theme-picker [(theme)]="m.theme" [(brandColor)]="m.brandColor" legend="Theme"
                             hint="Its guest menu, sign-in page, staff screens and kitchen display. Only you can change it later (on its page)." />
          </fieldset>

          <div class="pa-row pa-row--end">
            <button class="dc-btn dc-btn--ghost" type="button" (click)="closed.emit()">Cancel</button>
            <button class="dc-btn dc-btn--primary" type="submit" [disabled]="busy() || f.invalid">
              <dc-icon name="check" [size]="16" />{{ busy() ? 'Creating…' : 'Create restaurant' }}
            </button>
          </div>
        </form>
      }
    </div>
  `,
  styles: `
    form { display: flex; flex-direction: column; gap: var(--dc-space-4); }
    fieldset { margin: 0; min-width: 0; }
    legend { float: left; width: 100%; margin-bottom: var(--dc-space-3); }
    legend + * { clear: both; }
  `,
})
export class NewTenantComponent implements OnInit {
  private readonly api = inject(PlatformApi);
  private readonly toast = inject(ToastService);
  readonly plans = input.required<Plan[]>();
  readonly created = output<string>();
  readonly closed = output<void>();
  readonly openTenant = output<string>();

  protected readonly busy = signal(false);
  protected readonly errors = signal<Record<string, string>>({});
  protected readonly result = signal<{ tenantId: string; name: string; credentials: Credentials; emailed: boolean } | null>(null);
  protected readonly activePlans = computed(() => this.plans().filter((p) => p.isActive));
  protected readonly currencies = ['USD', 'PKR', 'AED', 'SAR', 'GBP', 'EUR', 'INR'];
  protected readonly zones = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.('timeZone') ?? [];
  protected slugEdited = false;
  protected m = this.blank();

  protected selectedPlan = () => this.plans().find((p) => p.code === this.m.planCode);

  private blank() {
    return {
      restaurantName: '', slug: '', currency: 'USD',
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      branchName: 'Main branch', ownerName: '', ownerEmail: '',
      planCode: '',
      billingCycle: 'monthly' as 'monthly' | 'yearly', billingEmail: '', sendEmail: true,
      theme: DEFAULT_THEME as RestaurantThemeId, brandColor: null as string | null,
    };
  }

  ngOnInit() {
    this.m.planCode = this.defaultPlan();
  }

  private defaultPlan() {
    return this.activePlans().find((p) => p.code !== 'trial')?.code ?? this.activePlans()[0]?.code ?? '';
  }

  protected onName(name: string) {
    if (!this.slugEdited) this.m.slug = slugify(name);
  }

  protected planLabel(p: Plan) {
    return `${p.name} · ${this.price(p)}`;
  }

  protected price(p: Plan) {
    const monthly = this.m.billingCycle === 'monthly';
    const amount = monthly ? p.priceMonthly : p.priceYearly;
    return amount === '0' || amount === '0.00' ? 'free' : `${money(amount, p.currency)} / ${monthly ? 'month' : 'year'}`;
  }

  protected reset() {
    this.result.set(null);
    this.errors.set({});
    this.slugEdited = false;
    this.m = { ...this.blank(), planCode: this.defaultPlan() };
  }

  protected async submit() {
    this.busy.set(true);
    this.errors.set({});
    try {
      const r = await this.api.createTenant({ ...this.m, billingEmail: this.m.billingEmail.trim() || null });
      this.result.set({ tenantId: r.tenantId, name: this.m.restaurantName.trim(), credentials: r.credentials, emailed: r.emailed });
      this.toast.success(`${this.m.restaurantName.trim()} created`);
      this.created.emit(r.tenantId);
    } catch (err) {
      const fields = fieldErrors(err);
      const msg = errorMessage(err);
      if (/URL is already taken/i.test(msg)) fields['slug'] = msg;
      if (/email already exists/i.test(msg)) fields['ownerEmail'] = msg;
      this.errors.set(fields);
      this.toast.error(msg);
    } finally {
      this.busy.set(false);
    }
  }
}
