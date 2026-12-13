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
  viewChildren,
} from '@angular/core';
import { DOCUMENT } from '@angular/common';
import { Router } from '@angular/router';
import { errorMessage } from '@dinecore/web-core';
import { ALLERGENS, ALLERGEN_LABELS, type PublicMenuItem } from '@dinecore/contracts';
import { AuroraComponent, IconComponent, MoneyPipe, SceneComponent, SheetComponent } from '@dinecore/ui';
import { MenuFilters, matchesFilters } from './menu-filters';
import { DietMarkComponent } from './diet-mark.component';
import { DEMO_MENU } from '../../data/demo-menu';
import { GuestStore } from '../../state/guest.store';
import { OrdersSheetComponent } from './orders-sheet.component';
import { ReviewSheetComponent } from './review-sheet.component';
import { CartStore } from '../../state/cart.store';
import { CartSheetComponent } from './cart-sheet.component';
import { ConciergeSheetComponent } from './concierge-sheet.component';
import { ItemCardComponent } from './item-card.component';
import { SignatureStoryComponent } from './signature-story.component';
import { ItemSheetComponent } from './item-sheet.component';

const PROMPTS = [
  'Something spicy under 2000',
  'A light lunch',
  'What pairs with steak?',
  'Vegan options',
  'Dessert for two',
];

@Component({
  selector: 'dc-menu-page',
  imports: [
    ItemCardComponent,
    SignatureStoryComponent,
    ItemSheetComponent,
    ConciergeSheetComponent,
    CartSheetComponent,
    OrdersSheetComponent,
    ReviewSheetComponent,
    MoneyPipe,
    AuroraComponent,
    SceneComponent,
    IconComponent,
    SheetComponent,
    DietMarkComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './menu.page.html',
  styleUrl: './menu.page.scss',
})
export class MenuPage {
  /** 'live' (QR session) or 'demo' — bound from the route's data. */
  readonly mode = input<'live' | 'demo'>('live');

  protected readonly store = inject(GuestStore);
  protected readonly cart = inject(CartStore);
  private readonly doc = inject(DOCUMENT);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly loaded = computed(() => !!this.store.menu());
  protected readonly loadError = signal('');
  protected readonly menu = computed(() => this.store.menu() ?? DEMO_MENU);
  protected readonly currency = computed(() => this.menu().restaurant.currency);
  protected readonly locale = computed(() => this.menu().restaurant.locale);
  protected readonly filters = inject(MenuFilters);
  protected readonly allergens = ALLERGENS;
  protected readonly allergenLabels = ALLERGEN_LABELS;
  protected readonly allergySheet = signal(false);
  /** Every dish that passes the guest's veg / non-veg and allergy filters. */
  private readonly visibleItems = computed(() => {
    const diet = this.filters.diet();
    const avoid = this.filters.avoid();
    return this.menu().items.filter((i) => matchesFilters(i, diet, avoid));
  });
  protected readonly hiddenCount = computed(() => this.menu().items.length - this.visibleItems().length);
  protected readonly picks = computed(() =>
    this.visibleItems().filter((i) => i.available && (i.tags.includes('chef_pick') || i.modelUrl)),
  );
  /** "Popular right now": this branch's best sellers, best first. */
  protected readonly popular = computed(() =>
    this.visibleItems()
      .filter((i) => i.available && i.popularRank)
      .sort((a, b) => (a.popularRank ?? 99) - (b.popularRank ?? 99)),
  );
  protected readonly sections = computed(() =>
    this.menu()
      .categories.map((c) => ({ ...c, items: this.visibleItems().filter((i) => i.categoryId === c.id) }))
      .filter((s) => s.items.length > 0),
  );
  /** The dish that opens the menu: first chef's pick with a photo, else any available dish with one. */
  protected readonly signature = computed(() => {
    const withPhoto = (i: PublicMenuItem) => i.available && !!i.imageUrl;
    return this.picks().find(withPhoto) ?? this.menu().items.find(withPhoto) ?? null;
  });
  protected readonly activeOrderCount = computed(() => this.store.activeOrders().length);
  /** "Table 7" whether the restaurant labels tables "7" or "Table 7". */
  protected readonly tableName = computed(() => {
    const label = this.menu().table.label;
    return /^table\b/i.test(label) ? label : `Table ${label}`;
  });

  protected readonly greeting = (() => {
    const h = new Date().getHours();
    return h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
  })();

  protected readonly activeCategory = signal<string | null>(null);
  protected readonly selectedItem = signal<PublicMenuItem | null>(null);
  protected readonly conciergeOpen = signal(false);
  protected readonly conciergeQuestion = signal<string | null>(null);
  protected readonly cartOpen = signal(false);
  protected readonly ordersOpen = signal(false);
  protected readonly reviewOpen = signal(false);
  protected readonly promptIndex = signal(0);
  protected readonly cartBump = signal(false);

  private readonly sectionEls = viewChildren<ElementRef<HTMLElement>>('section');
  private readonly chipEls = viewChildren<ElementRef<HTMLElement>>('chip');

  constructor() {
    effect(() => {
      const brand = this.menu().restaurant.brandColor;
      if (brand) this.doc.documentElement.style.setProperty('--dc-brand', brand);
    });

    // Once the guest asks for the bill (or it is paid / the table closes), ask once for a rating —
    // but never on top of what they are looking at (their bill, their share, the cart): it waits
    // until those sheets are closed.
    let reviewTimer: ReturnType<typeof setTimeout> | undefined;
    effect(() => {
      const s = this.store.session();
      const busy = this.ordersOpen() || this.cartOpen() || !!this.selectedItem() || this.reviewOpen();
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

    effect(() => {
      const id = this.activeCategory();
      const chip = this.chipEls().find((c) => c.nativeElement.dataset['id'] === id)?.nativeElement;
      chip?.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
    });

    // Scroll-spy (re-attached whenever the sections render).
    let io: IntersectionObserver | undefined;
    effect(() => {
      const els = this.sectionEls();
      io?.disconnect();
      io = new IntersectionObserver(
        (entries) => {
          const visible = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
          if (visible[0]) this.activeCategory.set((visible[0].target as HTMLElement).dataset['id'] ?? null);
        },
        { rootMargin: '-140px 0px -55% 0px' },
      );
      els.forEach((s) => io?.observe(s.nativeElement));
    });

    afterNextRender(() => {
      void this.load();
      const timer = setInterval(() => this.promptIndex.update((i) => (i + 1) % PROMPTS.length), 3200);
      this.destroyRef.onDestroy(() => {
        io?.disconnect();
        clearInterval(timer);
      });
    });
  }

  private async load() {
    if (this.mode() === 'demo') {
      this.store.startDemo();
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

  protected readonly prompt = computed(() => PROMPTS[this.promptIndex()]);

  protected scrollTo(categoryId: string) {
    this.doc.getElementById(`cat-${categoryId}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  protected skipStory() {
    this.doc.getElementById('menu-start')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  protected openItem(item: PublicMenuItem) {
    this.conciergeOpen.set(false);
    this.selectedItem.set(null);
    queueMicrotask(() => this.selectedItem.set(item));
  }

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
