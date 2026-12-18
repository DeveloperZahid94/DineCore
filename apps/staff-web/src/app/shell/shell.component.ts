import { ChangeDetectionStrategy, Component, DestroyRef, HostListener, computed, effect, inject, signal, untracked } from '@angular/core';
import { NavigationEnd, Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { toSignal } from '@angular/core/rxjs-interop';
import { DatePipe } from '@angular/common';
import { filter, map } from 'rxjs';
import { IconComponent, ThemeService, applyRestaurantLook } from '@dinecore/ui';
import { AuthStore, BranchStore, RealtimeService, ToastService, errorMessage, isSignInUrl } from '@dinecore/web-core';
import { NAV } from '../core/nav';
import { CommandPaletteComponent } from './command-palette.component';
import { ModulesStore } from '../core/modules.store';
import { ShiftStore } from '../core/shift.store';
import { TenantInfoService } from '../pages/dashboard/shared/tenant-info.service';
import { CallAlarmService } from '../core/call-alarm.service';
import { CallAlarmComponent } from './call-alarm.component';
import { IdleWatchComponent } from './idle-watch.component';

@Component({
  selector: 'dc-shell',
  imports: [RouterOutlet, RouterLink, RouterLinkActive, IconComponent, CommandPaletteComponent, DatePipe, CallAlarmComponent, IdleWatchComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './shell.component.html',
  styleUrl: './shell.component.scss',
  host: { '[class.focus-mode]': 'focusMode()', '[style.grid-template-columns]': "moduleMode() ? '1fr' : null" },
})
export class ShellComponent {
  protected readonly auth = inject(AuthStore);
  protected readonly branches = inject(BranchStore);
  protected readonly realtime = inject(RealtimeService);
  protected readonly shifts = inject(ShiftStore);
  protected readonly theme = inject(ThemeService);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);

  protected readonly drawerOpen = signal(false);
  protected readonly menuOpen = signal(false);
  protected readonly paletteOpen = signal(false);
  protected readonly loading = signal(true);
  protected readonly isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

  private readonly url = toSignal(
    this.router.events.pipe(filter((e) => e instanceof NavigationEnd), map((e) => (e as NavigationEnd).urlAfterRedirects)),
    { initialValue: this.router.url },
  );
  /** The kitchen display runs edge-to-edge without the sidebar. */
  protected readonly focusMode = computed(() => this.url().startsWith('/kitchen'));
  /** Payroll is its own workspace with its own menu and top bar (and a link back here). */
  protected readonly moduleMode = computed(() => this.url().startsWith('/payroll'));

  private readonly tenantInfo = inject(TenantInfoService);
  /** Everyone sees that orders have stopped; only people who run the restaurant see earlier warnings. */
  protected readonly planNotice = computed(() => {
    const t = this.tenantInfo.tenant();
    if (!t?.plan_expires_at || !t.plan_state || t.plan_state === 'ok') return null;
    const day = new Date(t.plan_expires_at).toLocaleDateString(undefined, { day: 'numeric', month: 'long' });
    if (t.plan_state === 'ended') return { bad: true, text: `Your ${t.plan_name} plan ended on ${day}, so new orders are paused. Open bills can still be paid. Contact DineCore to continue.` };
    if (!this.auth.can('tenant.manage')) return null;
    if (t.plan_state === 'grace') return { bad: true, text: `Your ${t.plan_name} plan was paid until ${day}. Orders stop 7 days after that. Contact DineCore to renew.` };
    return { bad: false, text: `Your ${t.plan_name} plan runs until ${day}. Contact DineCore to ${t.plan_code === 'trial' ? 'choose a plan' : 'renew'} and keep taking orders.` };
  });

  private readonly modules = inject(ModulesStore);
  protected readonly visible = computed(() =>
    NAV.filter((n) => this.modules.has(n.module) && (!n.perms.length || this.auth.canAny(...n.perms)) && this.auth.canOpenPage(n.page)));
  protected readonly groups = computed(() =>
    (['Operations', 'Setup', 'Insights'] as const)
      .map((g) => ({ name: g, items: this.visible().filter((n) => n.group === g) }))
      .filter((g) => g.items.length),
  );
  protected readonly current = computed(() => NAV.find((n) => this.url().startsWith(n.path)) ?? null);

  protected readonly initials = computed(() =>
    (this.auth.user()?.fullName ?? '?')
      .split(/\s+/)
      .map((p) => p[0])
      .slice(0, 2)
      .join('')
      .toUpperCase(),
  );
  protected readonly shiftOpen = signal(false);
  private readonly tick = signal(Date.now());
  /** "2h 15m" on shift. */
  protected readonly shiftFor = computed(() => {
    const at = this.shifts.shift()?.startedAt;
    if (!at) return '';
    const mins = Math.max(0, Math.floor((this.tick() - new Date(at).getTime()) / 60_000));
    return mins < 60 ? `${mins}m` : `${Math.floor(mins / 60)}h ${String(mins % 60).padStart(2, '0')}m`;
  });
  protected readonly tenantInitial = computed(() => (this.auth.user()?.tenantName ?? 'D').charAt(0).toUpperCase());

  constructor() {
    // A guest left a low rating: tell managers right away, while the guest is still nearby.
    const offReviews = this.realtime.on(['review.created'], (e) => {
      const p = e.payload as { rating?: number; tableLabel?: string; hasComment?: boolean };
      if (!this.auth.can('report.read') || (p.rating ?? 5) > 2) return;
      this.toast.show(`Table ${p.tableLabel ?? '?'} rated their visit ${p.rating}★${p.hasComment ? ' with a comment' : ''} — see Reports → Guest reviews.`, 'error', 9000);
    });
    inject(DestroyRef).onDestroy(offReviews);
    // A guest paid online (scan to pay): whoever takes payments checks it on the Cashier screen.
    const offClaims = this.realtime.on(['payment.claimed'], (e) => {
      const p = e.payload as { tableLabel?: string; option?: string };
      if (!this.auth.can('payment.record') || this.url().startsWith('/cashier')) return;
      this.toast.show(`Table ${p.tableLabel ?? '?'} paid online${p.option ? ` (${p.option})` : ''}: check it on the Cashier screen.`, 'info', 10000);
    });
    inject(DestroyRef).onDestroy(offClaims);
    this.shifts.init();
    void this.modules.load();
    void this.tenantInfo.load(true).catch(() => undefined);
    // The restaurant's theme, for the whole app (and kept on this device for the sign-in page).
    effect(() => {
      const t = this.tenantInfo.tenant();
      if (t) applyRestaurantLook({ theme: t.theme, brandColor: t.brand_color }, { remember: true });
    });
    inject(CallAlarmService).init();
    const clock = setInterval(() => this.tick.set(Date.now()), 30_000);
    inject(DestroyRef).onDestroy(() => clearInterval(clock));
    this.branches
      .load()
      .catch((err) => this.toast.error(errorMessage(err)))
      .finally(() => this.loading.set(false));
    // Signed out from elsewhere (another device took over, idle, another tab): go to the sign-in page,
    // which says why, and come back here after signing in again.
    effect(() => {
      if (this.auth.user()) return;
      untracked(() => {
        // "Sign out" was pressed: the next person starts on their own home page.
        if (this.signingOut) return;
        const here = this.router.url;
        if (isSignInUrl(here)) return;
        void this.router.navigate(['/login'], here && here !== '/' ? { queryParams: { returnUrl: here } } : {});
      });
    });
    this.router.events.pipe(filter((e) => e instanceof NavigationEnd)).subscribe(() => {
      this.drawerOpen.set(false);
      this.menuOpen.set(false);
      this.shiftOpen.set(false);
    });
  }

  @HostListener('document:keydown', ['$event'])
  protected onKey(e: KeyboardEvent) {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      this.paletteOpen.update((v) => !v);
    }
  }

  protected async startShift() {
    const b = this.branches.currentId();
    if (b) await this.shifts.start(b);
  }

  protected async endShift() {
    await this.shifts.end();
    this.shiftOpen.set(false);
  }

  protected selectBranch(event: Event) {
    this.branches.select((event.target as HTMLSelectElement).value);
  }

  private signingOut = false;

  protected async signOut() {
    this.signingOut = true;
    try {
      await this.auth.logout();
    } finally {
      await this.router.navigate(['/login']);
      this.signingOut = false;
    }
  }
}
