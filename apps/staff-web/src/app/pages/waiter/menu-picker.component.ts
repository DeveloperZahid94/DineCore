import { ChangeDetectionStrategy, Component, computed, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { toMinor } from '@dinecore/domain';
import { IconComponent, MoneyPipe } from '@dinecore/ui';

export interface AdminMenu {
  categories: { id: string; name: string; icon: string | null; isActive: boolean }[];
  items: AdminMenuItem[];
}
export interface AdminMenuItem {
  id: string; categoryId: string; name: string; basePrice: string; isAvailable: boolean; soldOutBranchIds: string[];
  variants: { id: string; name: string; price: string }[];
  addOnGroups: { id: string; name: string; minSelect: number; maxSelect: number; options: { id: string; name: string; price: string; isAvailable: boolean }[] }[];
}
export interface PickedLine {
  key: string; menuItemId: string; name: string; variantId: string | null; variantName: string | null;
  optionIds: string[]; optionNames: string[]; quantity: number; note: string; unitMinor: number;
}

/** Compact staff menu picker: search → configure → add lines → send. Prices are previews; the server prices the order. */
@Component({
  selector: 'dc-menu-picker',
  imports: [FormsModule, MoneyPipe, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (!configuring()) {
      <div class="search">
        <label class="dc-sr-only" for="pick-q">Search dishes</label>
        <input id="pick-q" class="dc-input" type="search" placeholder="Search dishes…" [ngModel]="query()" (ngModelChange)="query.set($event)" />
      </div>
      <div class="cats dc-no-scrollbar" role="group" aria-label="Categories">
        <button type="button" class="cat" [class.on]="!category()" (click)="category.set(null)">All</button>
        @for (c of categories(); track c.id) {
          <button type="button" class="cat" [class.on]="category() === c.id" (click)="category.set(c.id)">{{ c.icon }} {{ c.name }}</button>
        }
      </div>
      <ul class="dishes">
        @for (i of visible(); track i.id) {
          <li>
            <button type="button" class="dish" [disabled]="!available(i)" (click)="choose(i)">
              <span class="d-name">{{ i.name }}</span>
              <span class="d-price">
                @if (!available(i)) { Sold out } @else { {{ fromPrice(i) | money: currency() : locale() }} }
              </span>
            </button>
          </li>
        } @empty {
          <li class="dc-faint none">No dishes match.</li>
        }
      </ul>
    } @else {
      @let it = configuring()!;
      <div class="config">
        <button type="button" class="dc-btn dc-btn--ghost dc-btn--sm back" (click)="configuring.set(null)">← Back</button>
        <h3>{{ it.name }}</h3>
        @if (it.variants.length) {
          <fieldset class="grp">
            <legend>Size <span class="req">Required</span></legend>
            <div class="opts">
              @for (v of it.variants; track v.id) {
                <button type="button" class="opt" [class.on]="variantId() === v.id" [attr.aria-pressed]="variantId() === v.id" (click)="variantId.set(v.id)">
                  {{ v.name }} <small>{{ minor(v.price) | money: currency() : locale() }}</small>
                </button>
              }
            </div>
          </fieldset>
        }
        @for (g of it.addOnGroups; track g.id) {
          <fieldset class="grp">
            <legend>{{ g.name }}
              @if (g.minSelect > 0) { <span class="req">Pick {{ g.minSelect === g.maxSelect ? g.minSelect : g.minSelect + '–' + g.maxSelect }}</span> }
              @else { <span class="opt-l">Up to {{ g.maxSelect }}</span> }
            </legend>
            <div class="opts">
              @for (o of g.options; track o.id) {
                <button type="button" class="opt" [class.on]="optionIds().includes(o.id)" [disabled]="!o.isAvailable"
                        [attr.aria-pressed]="optionIds().includes(o.id)" (click)="toggleOption(g, o.id)">
                  {{ o.name }} @if (minor(o.price) > 0) { <small>+{{ minor(o.price) | money: currency() : locale() }}</small> }
                </button>
              }
            </div>
          </fieldset>
        }
        <label class="dc-field"><span>Note for the kitchen</span>
          <input class="dc-input" maxlength="200" placeholder="No onions, extra spicy…" [ngModel]="note()" (ngModelChange)="note.set($event)" />
        </label>
        <div class="add-row">
          <div class="stepper" role="group" aria-label="Quantity">
            <button type="button" aria-label="Decrease" (click)="qty.set(qty() > 1 ? qty() - 1 : 1)"><dc-icon name="minus" [size]="16" /></button>
            <output>{{ qty() }}</output>
            <button type="button" aria-label="Increase" (click)="qty.set(qty() < 50 ? qty() + 1 : 50)"><dc-icon name="plus" [size]="16" /></button>
          </div>
          <button type="button" class="dc-btn dc-btn--primary add" [disabled]="missing()" (click)="addLine()">
            {{ missing() ? 'Choose required options' : 'Add · ' + ((unitMinor() * qty()) | money: currency() : locale()) }}
          </button>
        </div>
      </div>
    }
  `,
  styles: `
    :host { display: flex; flex-direction: column; gap: var(--dc-space-3); }
    .cats { display: flex; gap: 6px; overflow-x: auto; }
    .cat { flex: none; min-height: 38px; padding: 0 14px; border-radius: var(--dc-radius-pill); border: 1px solid var(--dc-border);
      background: var(--dc-surface); font-weight: 700; font-size: var(--dc-text-sm); color: var(--dc-text-muted);
      &.on { background: var(--dc-text); color: var(--dc-bg); } }
    .dishes { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; max-height: 42dvh; overflow-y: auto; }
    .dish { display: flex; justify-content: space-between; gap: 12px; width: 100%; min-height: 48px; padding: 10px 14px;
      border-radius: var(--dc-radius-sm); border: 1px solid var(--dc-border); background: var(--dc-surface); text-align: left;
      &:hover:not(:disabled) { border-color: var(--dc-brand); } &:disabled { opacity: 0.45; } }
    .d-name { font-weight: 700; } .d-price { font-weight: 800; color: var(--dc-brand-2); white-space: nowrap; }
    .none { padding: 12px; }
    .config { display: flex; flex-direction: column; gap: var(--dc-space-3); }
    .back { align-self: flex-start; }
    h3 { font-size: var(--dc-text-xl); }
    .grp { border: 0; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px;
      legend { display: flex; align-items: center; gap: 8px; font-weight: 800; margin-bottom: 8px; padding: 0; } }
    .req, .opt-l { padding: 2px 8px; border-radius: var(--dc-radius-pill); font-size: 0.68rem; font-weight: 800; text-transform: uppercase; }
    .req { background: var(--dc-gradient); color: var(--dc-brand-ink); } .opt-l { background: var(--dc-surface-2); color: var(--dc-text-faint); }
    .opts { display: flex; flex-wrap: wrap; gap: 6px; }
    .opt { min-height: 44px; padding: 0 14px; border-radius: var(--dc-radius-pill); border: 1px solid var(--dc-border-strong);
      background: var(--dc-surface); font-weight: 700; font-size: var(--dc-text-sm);
      small { color: var(--dc-text-faint); margin-left: 4px; }
      &.on { border-color: var(--dc-brand); background: color-mix(in oklab, var(--dc-brand) 16%, transparent); }
      &:disabled { opacity: 0.4; } }
    .add-row { display: flex; gap: var(--dc-space-2); }
    .stepper { display: flex; align-items: center; border-radius: var(--dc-radius-pill); border: 1px solid var(--dc-border-strong);
      button { display: grid; place-items: center; width: 44px; height: 44px; border: 0; background: none; color: inherit; }
      output { min-width: 22px; text-align: center; font-weight: 800; } }
    .add { flex: 1; }
  `,
})
export class MenuPickerComponent {
  readonly menu = input.required<AdminMenu>();
  readonly branchId = input.required<string>();
  readonly currency = input('PKR');
  readonly locale = input('en');
  readonly added = output<PickedLine>();

  protected readonly minor = toMinor;
  protected readonly query = signal('');
  protected readonly category = signal<string | null>(null);
  protected readonly configuring = signal<AdminMenuItem | null>(null);
  protected readonly variantId = signal<string | null>(null);
  protected readonly optionIds = signal<string[]>([]);
  protected readonly note = signal('');
  protected readonly qty = signal(1);

  protected readonly categories = computed(() => this.menu().categories.filter((c) => c.isActive));
  protected readonly visible = computed(() => {
    const q = this.query().trim().toLowerCase();
    const active = new Set(this.categories().map((c) => c.id));
    return this.menu().items.filter(
      (i) => active.has(i.categoryId) && (!this.category() || i.categoryId === this.category()) && (!q || i.name.toLowerCase().includes(q)),
    );
  });

  protected readonly unitMinor = computed(() => {
    const it = this.configuring();
    if (!it) return 0;
    const base = toMinor(it.variants.find((v) => v.id === this.variantId())?.price ?? it.basePrice);
    const opts = it.addOnGroups.flatMap((g) => g.options).filter((o) => this.optionIds().includes(o.id));
    return base + opts.reduce((s, o) => s + toMinor(o.price), 0);
  });

  protected readonly missing = computed(() => {
    const it = this.configuring();
    if (!it) return true;
    if (it.variants.length && !this.variantId()) return true;
    return it.addOnGroups.some((g) => g.options.filter((o) => this.optionIds().includes(o.id)).length < g.minSelect);
  });

  protected available(i: AdminMenuItem) {
    return i.isAvailable && !i.soldOutBranchIds.includes(this.branchId());
  }

  protected fromPrice(i: AdminMenuItem) {
    return Math.min(...[i.basePrice, ...i.variants.map((v) => v.price)].map(toMinor));
  }

  protected choose(i: AdminMenuItem) {
    this.variantId.set(i.variants[0]?.id ?? null);
    this.optionIds.set([]);
    this.note.set('');
    this.qty.set(1);
    if (!i.variants.length && !i.addOnGroups.length) {
      this.configuring.set(i);
      this.addLine();
      return;
    }
    this.configuring.set(i);
  }

  protected toggleOption(g: AdminMenuItem['addOnGroups'][number], id: string) {
    const groupIds = g.options.map((o) => o.id);
    this.optionIds.update((ids) => {
      if (ids.includes(id)) return ids.filter((x) => x !== id);
      if (g.maxSelect === 1) return [...ids.filter((x) => !groupIds.includes(x)), id];
      return ids.filter((x) => groupIds.includes(x)).length >= g.maxSelect ? ids : [...ids, id];
    });
  }

  protected addLine() {
    const it = this.configuring();
    if (!it || this.missing()) return;
    const opts = it.addOnGroups.flatMap((g) => g.options).filter((o) => this.optionIds().includes(o.id));
    const optionIds = opts.map((o) => o.id).sort();
    this.added.emit({
      key: [it.id, this.variantId() ?? '-', optionIds.join('+'), this.note().trim()].join('|'),
      menuItemId: it.id, name: it.name, variantId: this.variantId(),
      variantName: it.variants.find((v) => v.id === this.variantId())?.name ?? null,
      optionIds, optionNames: opts.map((o) => o.name), quantity: this.qty(), note: this.note().trim(), unitMinor: this.unitMinor(),
    });
    this.configuring.set(null);
  }
}
