import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  signal,
  viewChild,
  viewChildren,
} from '@angular/core';
import { DOCUMENT } from '@angular/common';
import { Router } from '@angular/router';
import { errorMessage } from '@dinecore/web-core';
import { locate, locateFailureText } from '../../state/locate';
import { ALLERGENS, ALLERGEN_LABELS, type PublicMenu, type PublicMenuItem } from '@dinecore/contracts';
import { IconComponent, MoneyPipe, SheetComponent, applyRestaurantLook } from '@dinecore/ui';
import { MenuFilters, matchesFilters } from './menu-filters';
import { DietMarkComponent } from './diet-mark.component';
import { GuestStore } from '../../state/guest.store';
import { GamesComponent } from '../games/games.component';
import { OrdersSheetComponent } from './orders-sheet.component';
import { PayOnlineSheetComponent } from './pay-online-sheet.component';
import { ReviewSheetComponent } from './review-sheet.component';
import { CartStore } from '../../state/cart.store';
import { CartSheetComponent } from './cart-sheet.component';
import { ConciergeSheetComponent } from './concierge-sheet.component';
import { ItemCardComponent } from './item-card.component';
import { ItemSheetComponent } from './item-sheet.component';


/** Examples rotated in the search box placeholder (the AI understands free text). */
const PROMPTS = ['something spicy under 2000', 'a light lunch', 'vegan options', 'dessert for two', 'what goes with karahi?'];
const THEME_KEY = 'dc.guest.theme';
/** Shown while the real menu loads: empty, so a guest never glimpses the demo restaurant. */
const LOADING_MENU: PublicMenu = {
  restaurant: { name: '', tagline: null, currency: 'PKR', locale: 'en', brandColor: null, logoUrl: null },
  table: { label: '', branchName: '' },
  categories: [],
  items: [],
};

@Component({
  selector: 'dc-menu-page',
  imports: [
    ItemCardComponent,
    ItemSheetComponent,
    ConciergeSheetComponent,
    CartSheetComponent,
    OrdersSheetComponent,
    PayOnlineSheetComponent,
    ReviewSheetComponent,
    MoneyPipe,
    IconComponent,
    SheetComponent,
    DietMarkComponent,
    GamesComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './menu.page.html',
  styleUrl: './menu.page.scss',
})
export class MenuPage {
  /** 'live' (QR session) or 'demo' — bound from the route's data. */
  readonly mode = input<'live' | 'demo'>('live');

  protected readonly store = inject(GuestStore);
  /** This phone has not shown it is at the restaurant: 'confirm' (orders wait) or 'strict' (cannot order). */
  protected readonly locationAsk = computed(() => {
    const s = this.store.session();
    const l = s?.location;
    if (!l || l.check === 'off' || l.here === 'inside' || s.status === 'closed') return null;
    return l.check === 'strict' ? 'strict' : l.waits ? 'confirm' : null;
  });
  protected readonly locating = signal(false);
  protected readonly locateError = signal('');
  protected readonly cart = inject(CartStore);
  private readonly doc = inject(DOCUMENT);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly loaded = computed(() => !!this.store.menu());
  protected readonly loadError = signal('');
  protected readonly menu = computed(() => this.store.menu() ?? LOADING_MENU);
  protected readonly currency = computed(() => this.menu().restaurant.currency);
  protected readonly locale = computed(() => this.menu().restaurant.locale);
  protected readonly filters = inject(MenuFilters);
  protected readonly allergens = ALLERGENS;
  protected readonly allergenLabels = ALLERGEN_LABELS;
  protected readonly allergySheet = signal(false);
  /** Search box: matches dish names and descriptions. */
  protected readonly query = signal('');
  /** Dishes that pass the guest's veg / non-veg and allergy filters (for the allergy sheet count). */
  private readonly filteredItems = computed(() => {
    const diet = this.filters.diet();
    const avoid = this.filters.avoid();
    return this.menu().items.filter((i) => matchesFilters(i, diet, avoid));
  });
  /** ...and the search. */
  private readonly visibleItems = computed(() => {
    const q = this.query().trim().toLowerCase();
    if (!q) return this.filteredItems();
    return this.filteredItems().filter((i) => i.name.toLowerCase().includes(q) || (i.description ?? '').toLowerCase().includes(q));
  });
  protected readonly hiddenCount = computed(() => this.menu().items.length - this.filteredItems().length);
  protected readonly shownCount = computed(() => this.visibleItems().length);
  protected readonly sections = computed(() =>
    this.menu()
      .categories.map((c) => ({ ...c, items: this.visibleItems().filter((i) => i.categoryId === c.id) }))
      .filter((s) => s.items.length > 0),
  );
  protected readonly activeOrderCount = computed(() => this.store.activeOrders().length);
  /** "Table 7" whether the restaurant labels tables "7" or "Table 7". */
  protected readonly tableName = computed(() => {
    const label = this.menu().table.label;
    if (!label) return '';
    return /^table\b/i.test(label) ? label : `Table ${label}`;
  });

  /** Light or dark menu, chosen by the guest (remembered on this phone). */
  protected readonly light = signal(readTheme() === 'light');
  protected readonly promptIndex = signal(0);
  protected readonly prompt = computed(() => PROMPTS[this.promptIndex()]);

  protected readonly activeCategory = signal<string | null>(null);
  protected readonly selectedItem = signal<PublicMenuItem | null>(null);
  protected readonly conciergeOpen = signal(false);
  protected readonly conciergeQuestion = signal<string | null>(null);
  protected readonly cartOpen = signal(false);
  protected readonly ordersOpen = signal(false);
  protected readonly reviewOpen = signal(false);
  protected readonly gamesOpen = signal(false);
  /** Scan to pay (tables that allow it). */
  protected readonly payOpen = signal(false);
  protected readonly cartBump = signal(false);

  private readonly sectionEls = viewChildren<ElementRef<HTMLElement>>('section');
  private readonly chipEls = viewChildren<ElementRef<HTMLElement>>('chip');
  private readonly track = viewChild<ElementRef<HTMLElement>>('track');
  /** While the page scrolls to a tapped category, the scroll-spy keeps quiet (no walking through every chip). */
  private jumpingUntil = 0;

  constructor() {
    // Only a loaded menu repaints the page: the QR page has already applied this restaurant's look.
    effect(() => {
      const restaurant = this.store.menu()?.restaurant;
      if (restaurant) applyRestaurantLook({ theme: restaurant.theme, brandColor: restaurant.brandColor }, {}, this.doc);
    });

    // Once the guest asks for the bill (or it is paid / the table closes), ask once for a rating —
    // but never on top of what they are looking at (their bill, their share, the cart): it waits
    // until those sheets are closed.
    let reviewTimer: ReturnType<typeof setTimeout> | undefined;
    effect(() => {
      const s = this.store.session();
      const busy = this.ordersOpen() || this.cartOpen() || !!this.selectedItem() || this.reviewOpen() || this.gamesOpen() || this.payOpen();
      clearTimeout(reviewTimer);
      if (!s || s.review || this.store.mode() === 'demo' || busy) return;
      const ordered = s.orders.some((o) => o.status !== 'cancelled');
      const billTime = s.status !== 'open' || s.openRequests.some((r) => r.kind === 'bill') || s.bill?.status === 'paid';
      const key = `dc.guest.reviewAsked.${s.sessionId}`;
      if (!ordered || !billTime || sessionStorage.getItem(key)) return;
      reviewTimer = setTimeout(() => {
        sessionStorage.setItem(key, '1');
        this.reviewOpen.set(true);
      }, 1500);
    });

    let first = true;
    effect(() => {
      this.cart.pulse();
      if (first) {
        first = false;
        return;
      }
      this.cartBump.set(false);
      requestAnimationFrame(() => this.cartBump.set(true));
    });

    // Keep the active chip in view by sliding the chip row only: scrollIntoView would also touch the
    // page's own scroll, and Safari then cuts one of the two smooth scrolls short.
    effect(() => {
      const id = this.activeCategory();
      const track = this.track()?.nativeElement;
      const chip = this.chipEls().find((c) => c.nativeElement.dataset['id'] === id)?.nativeElement;
      if (!track || !chip) return;
      const t = track.getBoundingClientRect();
      const c = chip.getBoundingClientRect();
      track.scrollTo({ left: track.scrollLeft + c.left - t.left - (t.width - c.width) / 2, behavior: this.motion() });
    });

    // Scroll-spy (re-attached whenever the sections render).
    let io: IntersectionObserver | undefined;
    effect(() => {
      const els = this.sectionEls();
      io?.disconnect();
      io = new IntersectionObserver(
        (entries) => {
          if (Date.now() < this.jumpingUntil) return;
          const visible = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
          if (visible[0]) this.activeCategory.set((visible[0].target as HTMLElement).dataset['id'] ?? null);
        },
        { rootMargin: '-140px 0px -55% 0px' },
      );
      els.forEach((s) => io?.observe(s.nativeElement));
    });

    afterNextRender(() => {
      void this.load();
      const timer = setInterval(() => this.promptIndex.update((i) => (i + 1) % PROMPTS.length), 3500);
      this.destroyRef.onDestroy(() => {
        io?.disconnect();
        clearInterval(timer);
      });
    });
  }

  private async load() {
    if (this.mode() === 'demo') {
      await this.store.startDemo();
      return;
    }
    if (!this.store.hasSession()) {
      await this.router.navigate(['/'], { replaceUrl: true });
      return;
    }
    try {
      await Promise.all([this.store.loadMenu(), this.store.loadSession()]);
      const sid = this.store.sessionId();
      if (sid) this.cart.bindSession(sid);
    } catch (err) {
      this.loadError.set(errorMessage(err, 'We could not load the menu.'));
    }
  }

  /** A tapped chip lights up at once; the page then glides to its dishes. */
  protected scrollTo(categoryId: string) {
    const section = this.doc.getElementById(`cat-${categoryId}`);
    if (!section) return;
    this.activeCategory.set(categoryId);
    const win = this.doc.defaultView;
    // Quiet until the scroll has finished (scrollend), with a time limit for browsers without it.
    this.jumpingUntil = Date.now() + 1200;
    win?.addEventListener('scrollend', () => (this.jumpingUntil = 0), { once: true });
    section.scrollIntoView({ behavior: this.motion(), block: 'start' });
  }

  private motion(): ScrollBehavior {
    return this.doc.defaultView?.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
  }

  protected async shareLocation() {
    this.locating.set(true);
    this.locateError.set('');
    try {
      const found = await locate();
      if (!found.ok) {
        this.locateError.set(locateFailureText(found.reason));
        return;
      }
      await this.store.shareLocation(found.position);
    } catch (err) {
      this.locateError.set(errorMessage(err));
    } finally {
      this.locating.set(false);
    }
  }

  protected toggleTheme() {
    const light = !this.light();
    this.light.set(light);
    try {
      localStorage.setItem(THEME_KEY, light ? 'light' : 'dark');
    } catch {
      /* private mode */
    }
  }

  protected openItem(item: PublicMenuItem) {
    this.conciergeOpen.set(false);
    this.selectedItem.set(null);
    queueMicrotask(() => this.selectedItem.set(item));
  }

  /** The AI concierge is a plan module; the menu says if it is off (missing = on). */
  protected readonly aiOn = computed(() => this.menu().features?.ai !== false);

  protected askAi(question?: string) {
    this.conciergeQuestion.set(question?.trim() || null);
    this.conciergeOpen.set(true);
  }

  protected closeConcierge() {
    this.conciergeOpen.set(false);
    this.conciergeQuestion.set(null);
  }

  protected showOrders() {
    this.cartOpen.set(false);
    this.ordersOpen.set(true);
  }
}

function readTheme(): 'light' | 'dark' {
  try {
    return localStorage.getItem(THEME_KEY) === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}
