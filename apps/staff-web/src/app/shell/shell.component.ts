import { ChangeDetectionStrategy, Component, DestroyRef, HostListener, computed, inject, signal } from '@angular/core';
import { NavigationEnd, Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { toSignal } from '@angular/core/rxjs-interop';
import { filter, map } from 'rxjs';
import { IconComponent } from '@dinecore/ui';
import { AuthStore, BranchStore, RealtimeService, ToastService, errorMessage } from '@dinecore/web-core';
import { NAV } from '../core/nav';
import { CommandPaletteComponent } from './command-palette.component';

@Component({
  selector: 'dc-shell',
  imports: [RouterOutlet, RouterLink, RouterLinkActive, IconComponent, CommandPaletteComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './shell.component.html',
  styleUrl: './shell.component.scss',
  host: { '[class.focus-mode]': 'focusMode()' },
})
export class ShellComponent {
  protected readonly auth = inject(AuthStore);
  protected readonly branches = inject(BranchStore);
  protected readonly realtime = inject(RealtimeService);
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

  protected readonly visible = computed(() => NAV.filter((n) => this.auth.canAny(...n.perms)));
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
  protected readonly tenantInitial = computed(() => (this.auth.user()?.tenantName ?? 'D').charAt(0).toUpperCase());

  constructor() {
    // A guest left a low rating: tell managers right away, while the guest is still nearby.
    const offReviews = this.realtime.on(['review.created'], (e) => {
      const p = e.payload as { rating?: number; tableLabel?: string; hasComment?: boolean };
      if (!this.auth.can('report.read') || (p.rating ?? 5) > 2) return;
      this.toast.show(`Table ${p.tableLabel ?? '?'} rated their visit ${p.rating}★${p.hasComment ? ' with a comment' : ''} — see Reports → Guest reviews.`, 'error', 9000);
    });
    inject(DestroyRef).onDestroy(offReviews);
    this.branches
      .load()
      .catch((err) => this.toast.error(errorMessage(err)))
      .finally(() => this.loading.set(false));
    this.router.events.pipe(filter((e) => e instanceof NavigationEnd)).subscribe(() => {
      this.drawerOpen.set(false);
      this.menuOpen.set(false);
    });
  }

  @HostListener('document:keydown', ['$event'])
  protected onKey(e: KeyboardEvent) {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      this.paletteOpen.update((v) => !v);
    }
  }

  protected selectBranch(event: Event) {
    this.branches.select((event.target as HTMLSelectElement).value);
  }

  protected async signOut() {
    await this.auth.logout();
    await this.router.navigate(['/login']);
  }
}
