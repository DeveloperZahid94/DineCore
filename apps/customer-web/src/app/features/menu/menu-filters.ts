import { Injectable, computed, effect, signal } from '@angular/core';
import type { Allergen, PublicMenuItem } from '@dinecore/contracts';
import { dietOf } from './diet';

export type DietFilter = 'all' | 'veg' | 'non_veg';
const KEY = 'dc.menu.filters.v1';

/**
 * Guest menu filters: veg / non-veg and allergens to avoid. Kept for the
 * browser session (sessionStorage), so they survive a reload at the table but
 * never follow the phone to another visit.
 */
@Injectable({ providedIn: 'root' })
export class MenuFilters {
  readonly diet = signal<DietFilter>('all');
  readonly avoid = signal<Allergen[]>([]);
  readonly active = computed(() => this.diet() !== 'all' || this.avoid().length > 0);

  constructor() {
    try {
      const saved = JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as { diet?: DietFilter; avoid?: Allergen[] } | null;
      if (saved?.diet === 'veg' || saved?.diet === 'non_veg') this.diet.set(saved.diet);
      if (Array.isArray(saved?.avoid)) this.avoid.set(saved.avoid.slice(0, 14));
    } catch {
      /* storage unavailable: start clean */
    }
    effect(() => {
      try {
        sessionStorage.setItem(KEY, JSON.stringify({ diet: this.diet(), avoid: this.avoid() }));
      } catch {
        /* private mode: filters just won't persist */
      }
    });
  }

  toggleDiet(d: Exclude<DietFilter, 'all'>) {
    this.diet.update((cur) => (cur === d ? 'all' : d));
  }

  toggleAvoid(a: Allergen) {
    this.avoid.update((list) => (list.includes(a) ? list.filter((x) => x !== a) : [...list, a]));
  }

  clear() {
    this.diet.set('all');
    this.avoid.set([]);
  }
}

/**
 * Does a dish pass the filters? Unmarked dishes are hidden by the veg/non-veg
 * filters: we only show what the restaurant has actually confirmed.
 */
export function matchesFilters(item: PublicMenuItem, diet: DietFilter, avoid: readonly Allergen[]): boolean {
  const d = dietOf(item);
  if (diet === 'veg' && d !== 'veg' && d !== 'vegan') return false;
  if (diet === 'non_veg' && d !== 'non_veg' && d !== 'egg') return false;
  return !avoid.some((a) => item.allergens.includes(a));
}
