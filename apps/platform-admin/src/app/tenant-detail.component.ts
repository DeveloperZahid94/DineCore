import { ChangeDetectionStrategy, Component, OnInit, inject, input, output, signal } from '@angular/core';
import { DatePipe, DecimalPipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { IconComponent, PagesComponent, SheetComponent, ThemePickerComponent, paged } from '@dinecore/ui';
import { type RestaurantThemeId, themeOf } from '@dinecore/contracts';
import { ToastService, errorMessage } from '@dinecore/web-core';
import { NoticeFormComponent } from './notice-form.component';
import { CredentialsCardComponent } from './credentials-card.component';
import { EmailSettingsComponent } from './email-settings.component';
import { InvoiceListComponent } from './invoice-list.component';
import { TenantModulesComponent } from './tenant-modules.component';
import { TenantDeleteComponent } from './tenant-delete.component';
import { TenantMediaComponent } from './tenant-media.component';
import {
  PlatformApi, SUBSCRIPTION_BADGE, SUBSCRIPTION_LABEL, money,
  type Credentials, type Plan, type TenantDetail, type TenantStatus, type TenantUser,
} from './platform-api';

type Section = 'overview' | 'membership' | 'look' | 'modules' | 'invoices' | 'users' | 'email' | 'photos' | 'close';

/** Everything the platform admin can do for one restaurant. */
@Component({
  selector: 'dc-tenant-detail',
  imports: [FormsModule, DatePipe, DecimalPipe, IconComponent, CredentialsCardComponent, EmailSettingsComponent, InvoiceListComponent, TenantModulesComponent, PagesComponent, SheetComponent, NoticeFormComponent, TenantDeleteComponent, TenantMediaComponent, ThemePickerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './tenant-detail.component.html',
  styleUrl: './tenant-detail.component.scss',
})
export class TenantDetailComponent implements OnInit {
  private readonly api = inject(PlatformApi);
  private readonly toast = inject(ToastService);

  readonly tenantId = input.required<string>();
  readonly plans = input.required<Plan[]>();
  readonly changed = output<void>();
  /** The restaurant was deleted for good. */
  readonly deleted = output<void>();

  protected readonly detail = signal<TenantDetail | null>(null);
  protected readonly users = paged(() => this.detail()?.users, () => this.tenantId());
  /** Beside the usage and billing cards, so a shorter page keeps the overview on one screen. */
  protected readonly history = paged(() => this.detail()?.history, () => this.tenantId(), 6);
  protected readonly section = signal<Section>('overview');
  protected readonly busy = signal(false);
  protected readonly noticing = signal(false);
  protected readonly subLabel = SUBSCRIPTION_LABEL;
  protected readonly subBadge = SUBSCRIPTION_BADGE;
  protected readonly sections: { id: Section; label: string; icon: 'gauge' | 'layers' | 'receipt' | 'users' | 'mail' | 'grid' | 'palette' | 'image' | 'archive' }[] = [
    { id: 'overview', label: 'Overview', icon: 'gauge' },
    { id: 'membership', label: 'Membership', icon: 'layers' },
    { id: 'look', label: 'Look', icon: 'palette' },
    { id: 'modules', label: 'Modules', icon: 'grid' },
    { id: 'invoices', label: 'Invoices', icon: 'receipt' },
    { id: 'users', label: 'Users', icon: 'users' },
    { id: 'email', label: 'Email', icon: 'mail' },
    { id: 'photos', label: 'Photos', icon: 'image' },
    { id: 'close', label: 'Cancel or delete', icon: 'archive' },
  ];

  // membership form
  protected sub = { planCode: '', billingCycle: 'monthly' as 'monthly' | 'yearly', billingEmail: '', paidThrough: '' };
  protected statusReason = '';
  protected cancelMode: 'period_end' | 'immediate' = 'period_end';
  protected cancelReason = '';
  protected readonly confirmCancel = signal(false);
  protected resumeReason = '';
  // look: only the platform chooses it
  protected readonly lookTheme = signal<RestaurantThemeId>('ember');
  protected readonly lookColor = signal<string | null>(null);
  // invoices
  protected inv = { dueDays: 7, notes: '', sendEmail: true };
  // users
  protected readonly resetFor = signal<TenantUser | null>(null);
  protected resetSendEmail = true;
  protected readonly issued = signal<{ credentials: Credentials; emailed: boolean; name: string } | null>(null);

  async ngOnInit() {
    await this.load();
  }

  protected async load() {
    try {
      const d = await this.api.tenant(this.tenantId());
      this.detail.set(d);
      this.lookTheme.set(themeOf(d.theme).id);
      this.lookColor.set(d.brandColor);
      this.sub = {
        planCode: d.planCode,
        billingCycle: d.subscription.billingCycle,
        billingEmail: d.subscription.billingEmail ?? '',
        paidThrough: d.subscription.paidThrough ? d.subscription.paidThrough.slice(0, 10) : '',
      };
    } catch (err) {
      this.toast.error(errorMessage(err));
    }
  }

  protected money = money;

  protected usagePct(used: number, limit: number) {
    return Math.min(100, Math.round((used / Math.max(limit, 1)) * 100));
  }

  protected actionLabel(a: string) {
    return a.replace(/^platform\./, '').replace(/_/g, ' ');
  }

  protected selectablePlans() {
    const current = this.detail()?.planCode;
    return this.plans().filter((p) => p.isActive || p.code === current);
  }

  protected planPrice(p: Plan) {
    const amount = this.sub.billingCycle === 'yearly' ? p.priceYearly : p.priceMonthly;
    return Number(amount) === 0 ? 'free' : `${money(amount, p.currency)} / ${this.sub.billingCycle === 'yearly' ? 'year' : 'month'}`;
  }

  // ------------------------------------------------------------ actions
  private async act(fn: (t: TenantDetail) => Promise<string | void>) {
    const t = this.detail();
    if (!t) return;
    this.busy.set(true);
    try {
      const msg = await fn(t);
      if (msg) this.toast.success(msg);
      await this.load();
      this.changed.emit();
    } catch (err) {
      this.toast.error(errorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }

  protected saveSubscription() {
    return this.act(async (t) => {
      await this.api.updateSubscription(t.id, {
        planCode: this.sub.planCode,
        billingCycle: this.sub.billingCycle,
        billingEmail: this.sub.billingEmail.trim() || null,
        paidThrough: this.sub.paidThrough || null,
      });
      return `Membership updated for ${t.name}`;
    });
  }

  protected saveLook() {
    return this.act(async (t) => {
      await this.api.setTenantTheme(t.id, this.lookTheme(), this.lookColor());
      return `${t.name} now uses the ${themeOf(this.lookTheme()).name} theme${this.lookColor() ? ' with its own accent colour' : ''}`;
    });
  }

  protected setStatus(status: TenantStatus) {
    return this.act(async (t) => {
      await this.api.setStatus(t.id, status, this.statusReason.trim());
      this.statusReason = '';
      return `${t.name} is now ${status}`;
    });
  }

  protected cancel() {
    return this.act(async (t) => {
      const r = await this.api.cancel(t.id, this.cancelMode, this.cancelReason.trim());
      this.confirmCancel.set(false);
      this.cancelReason = '';
      return r.mode === 'immediate'
        ? `${t.name}'s membership has ended. Staff have been signed out.`
        : `${t.name}'s membership will end on ${new Date(r.effectiveAt ?? '').toLocaleDateString()}`;
    });
  }

  protected resume() {
    return this.act(async (t) => {
      await this.api.resume(t.id, this.resumeReason.trim());
      this.resumeReason = '';
      return `${t.name}'s membership resumed`;
    });
  }

  protected generateInvoice() {
    return this.act(async (t) => {
      const r = await this.api.generateInvoice(t.id, { dueDays: Number(this.inv.dueDays), notes: this.inv.notes.trim() || null, sendEmail: this.inv.sendEmail });
      this.inv.notes = '';
      return `Invoice ${r.invoice.number} created for ${money(r.invoice.amount, r.invoice.currency)}${r.emailed ? ' and emailed' : ''}`;
    });
  }

  protected startReset(u: TenantUser) {
    this.issued.set(null);
    this.resetSendEmail = true;
    this.resetFor.set(u);
  }

  protected resetPassword(u: TenantUser) {
    return this.act(async () => {
      const r = await this.api.resetPassword(u.id, this.resetSendEmail);
      this.resetFor.set(null);
      this.issued.set({ ...r, name: u.fullName });
      return `Temporary password issued for ${u.fullName}`;
    });
  }
}
