import { AccountsSettingsComponent } from './accounts-settings.component';
import { OnlinePaySettingsComponent } from './online-pay-settings.component';
import { SecuritySettingsComponent } from './security-settings.component';
import { OrderLocationSettingsComponent } from './order-location-settings.component';
import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { API_URL, AuthStore, BranchStore, ToastService, errorCode, errorMessage, fieldErrors, mediaUrl } from '@dinecore/web-core';
import { IconComponent, PagesComponent, RevealDirective, SheetComponent, paged } from '@dinecore/ui';
import { DEFAULT_THEME, type RestaurantThemeId, themeOf } from '@dinecore/contracts';
import { ConfirmComponent } from '../dashboard/shared/confirm.component';
import { TenantInfoService, type TenantInfo } from '../dashboard/shared/tenant-info.service';
import { WhatsAppSettingsComponent } from './whatsapp-settings.component';
import { KitchenVoiceSettingsComponent } from './kitchen-voice-settings.component';
import { TaxSettingsComponent } from './tax-settings.component';
import { ModulesStore } from '../../core/modules.store';

type Tab = 'restaurant' | 'taxes' | 'accounts' | 'online' | 'security' | 'whatsapp' | 'branch' | 'billing' | 'kitchen' | 'branches';

interface BranchFull {
  id: string; name: string; phone: string | null; addressLine: string | null; city: string | null; country: string | null;
  timezone: string; taxInclusive: boolean; isActive: boolean; version: number;
  taxRate?: string | number; serviceChargeRate?: string | number; requireOrderConfirmation?: boolean; receiptFooter?: string | null;
}

const CURRENCIES = ['PKR', 'USD', 'EUR', 'GBP', 'AED', 'SAR', 'INR', 'CAD', 'AUD', 'TRY', 'MYR', 'SGD', 'QAR', 'KWD', 'BDT'];
const LOCALES = ['en', 'en-PK', 'en-US', 'en-GB', 'en-AE', 'en-IN', 'ur-PK', 'ar-AE', 'fr-FR', 'de-DE', 'tr-TR'];

@Component({
  selector: 'dc-settings-page',
  imports: [FormsModule, SheetComponent, ConfirmComponent, IconComponent, RevealDirective, TaxSettingsComponent, AccountsSettingsComponent, OnlinePaySettingsComponent, SecuritySettingsComponent, OrderLocationSettingsComponent, WhatsAppSettingsComponent, KitchenVoiceSettingsComponent, PagesComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './settings.page.html',
  styleUrl: './settings.page.scss',
})
export class SettingsPage {
  protected readonly modules = inject(ModulesStore);
  private readonly http = inject(HttpClient);
  protected readonly api = inject(API_URL);
  protected readonly auth = inject(AuthStore);
  protected readonly branches = inject(BranchStore);
  private readonly toast = inject(ToastService);
  private readonly tenantInfo = inject(TenantInfoService);
  protected readonly mediaUrl = mediaUrl;
  protected readonly currencies = CURRENCIES;
  protected readonly locales = LOCALES;
  protected readonly zones: string[] = (Intl as unknown as { supportedValuesOf(k: string): string[] }).supportedValuesOf('timeZone');

  protected readonly canTenant = computed(() => this.auth.can('tenant.manage'));
  protected readonly canBranch = computed(() => this.auth.can('branch.manage'));
  protected readonly tab = signal<Tab>('restaurant');
  protected readonly saving = signal(false);
  protected readonly errors = signal<Record<string, string>>({});

  protected readonly tenant = signal<TenantInfo | null>(null);
  /** brandColor: the accent over the theme (shown, not edited: the look is set by DineCore). */
  protected t = { name: '', currency: 'PKR', locale: 'en', brandColor: null as string | null, logoUrl: '' as string | null, tagline: '' };
  protected readonly theme = signal<RestaurantThemeId>(DEFAULT_THEME);
  protected readonly themeName = computed(() => themeOf(this.theme()).name);
  protected readonly previewLight = signal(false);
  protected readonly uploading = signal(false);

  protected readonly branch = signal<BranchFull | null>(null);
  protected b = { name: '', timezone: 'UTC', phone: '', addressLine: '', city: '', country: '', isActive: true };
  protected bill = { requireOrderConfirmation: false, receiptFooter: '' };

  protected readonly allBranches = signal<BranchFull[] | null>(null);
  protected readonly branchPage = paged(() => this.allBranches());
  protected readonly creating = signal(false);
  protected nb = { name: '', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, city: '' };
  protected readonly archiving = signal<BranchFull | null>(null);

  constructor() {
    if (!this.canTenant()) this.tab.set('branch');
    void this.loadTenant();
    effect(() => {
      if (this.branches.currentId()) void this.loadBranch();
    });
    effect(() => {
      if (this.tab() === 'branches') void this.loadBranches();
    });
  }

  // ---------------------------------------------------------------- restaurant
  async loadTenant() {
    try {
      const t = await this.tenantInfo.load(true);
      this.tenant.set(t);
      this.t = { name: t.name, currency: t.currency, locale: t.locale, brandColor: t.brand_color, logoUrl: t.logo_url, tagline: t.tagline ?? '' };
      this.theme.set(themeOf(t.theme).id);
    } catch (err) {
      this.toast.error(errorMessage(err));
    }
  }

  protected async uploadLogo(event: Event) {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    this.uploading.set(true);
    try {
      const fd = new FormData();
      fd.append('file', file, file.name);
      const res = await firstValueFrom(this.http.post<{ url: string; kind: string }>(`${this.api}/api/v1/media`, fd));
      if (res.kind !== 'image') throw new Error('Please upload an image');
      this.t.logoUrl = res.url;
      this.toast.success('Logo uploaded — save to apply');
    } catch (err) {
      this.toast.error(errorMessage(err, err instanceof Error ? err.message : undefined));
    } finally {
      this.uploading.set(false);
    }
  }

  protected async saveTenant() {
    const t = this.tenant();
    if (!t) return;
    this.saving.set(true);
    this.errors.set({});
    try {
      await firstValueFrom(this.http.put(`${this.api}/api/v1/tenant`, {
        version: t.version, name: this.t.name.trim(), currency: this.t.currency, locale: this.t.locale,
        logoUrl: this.t.logoUrl || null, tagline: this.t.tagline.trim() || null,
      }));
      this.toast.success('Restaurant profile saved');
      await this.loadTenant();
    } catch (err) {
      await this.handle(err, () => this.loadTenant());
    } finally {
      this.saving.set(false);
    }
  }

  // ---------------------------------------------------------------- branch
  async loadBranch() {
    const id = this.branches.currentId();
    if (!id) return;
    try {
      const br = await firstValueFrom(this.http.get<BranchFull>(`${this.api}/api/v1/branches/${id}`));
      this.branch.set(br);
      this.b = { name: br.name, timezone: br.timezone, phone: br.phone ?? '', addressLine: br.addressLine ?? '', city: br.city ?? '', country: br.country ?? '', isActive: br.isActive };
      this.bill = { requireOrderConfirmation: !!br.requireOrderConfirmation, receiptFooter: br.receiptFooter ?? '' };
    } catch (err) {
      this.toast.error(errorMessage(err));
    }
  }

  protected async saveBranch() {
    const br = this.branch();
    if (!br) return;
    this.saving.set(true);
    this.errors.set({});
    try {
      await firstValueFrom(this.http.put(`${this.api}/api/v1/branches/${br.id}`, {
        version: br.version, name: this.b.name.trim(), timezone: this.b.timezone, phone: this.b.phone || null,
        addressLine: this.b.addressLine || null, city: this.b.city || null, country: this.b.country ? this.b.country.toUpperCase() : null,
        taxInclusive: br.taxInclusive, isActive: this.b.isActive,
      }));
      this.toast.success('Branch saved');
      await Promise.all([this.loadBranch(), this.branches.load()]);
    } catch (err) {
      await this.handle(err, () => this.loadBranch());
    } finally {
      this.saving.set(false);
    }
  }

  protected async saveBilling() {
    const br = this.branch();
    if (!br) return;
    this.saving.set(true);
    try {
      await firstValueFrom(this.http.put(`${this.api}/api/v1/branches/${br.id}/settings`, {
        version: br.version, requireOrderConfirmation: this.bill.requireOrderConfirmation,
        receiptFooter: this.bill.receiptFooter.trim() || null,
      }));
      this.toast.success('Service settings saved');
      await this.loadBranch();
    } catch (err) {
      await this.handle(err, () => this.loadBranch());
    } finally {
      this.saving.set(false);
    }
  }

  // ---------------------------------------------------------------- branches list
  async loadBranches() {
    try {
      const res = await firstValueFrom(this.http.get<{ items: BranchFull[] }>(`${this.api}/api/v1/branches?includeArchived=false`));
      this.allBranches.set(res.items);
    } catch (err) {
      this.toast.error(errorMessage(err));
    }
  }

  protected async createBranch() {
    if (!this.nb.name.trim()) return;
    this.saving.set(true);
    this.errors.set({});
    try {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/branches`, { name: this.nb.name.trim(), timezone: this.nb.timezone, city: this.nb.city || null }));
      this.toast.success(`${this.nb.name} created`);
      this.creating.set(false);
      this.nb = { name: '', timezone: this.nb.timezone, city: '' };
      await Promise.all([this.loadBranches(), this.branches.load()]);
    } catch (err) {
      if (errorCode(err) === 'plan_limit') this.toast.error(`${errorMessage(err)} Contact DineCore to upgrade your plan.`);
      else {
        this.errors.set(fieldErrors(err));
        this.toast.error(errorMessage(err));
      }
    } finally {
      this.saving.set(false);
    }
  }

  protected async archiveBranch() {
    const br = this.archiving();
    if (!br) return;
    this.saving.set(true);
    try {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/branches/${br.id}/archive`, { version: br.version }));
      this.toast.success(`${br.name} archived`);
      await Promise.all([this.loadBranches(), this.branches.load()]);
    } catch (err) {
      await this.handle(err, () => this.loadBranches());
    } finally {
      this.archiving.set(null);
      this.saving.set(false);
    }
  }

  private async handle(err: unknown, reload: () => Promise<void>) {
    if (errorCode(err) === 'version_conflict') {
      this.toast.error('These settings were changed by someone else — reloaded the latest values.');
      await reload();
    } else {
      this.errors.set(fieldErrors(err));
      this.toast.error(errorMessage(err));
    }
  }
}
