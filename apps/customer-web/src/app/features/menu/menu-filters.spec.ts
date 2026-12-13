import type { PublicMenuItem } from '@dinecore/contracts';
import { matchesFilters } from './menu-filters';

const dish = (tags: string[], allergens: string[] = []) => ({ tags, allergens }) as unknown as PublicMenuItem;

describe('matchesFilters', () => {
  it('shows everything when no filter is on', () => {
    expect(matchesFilters(dish([]), 'all', [])).toBe(true);
    expect(matchesFilters(dish(['non_veg']), 'all', [])).toBe(true);
  });

  it('veg shows only dishes marked vegetarian or vegan', () => {
    expect(matchesFilters(dish(['veg']), 'veg', [])).toBe(true);
    expect(matchesFilters(dish(['vegan']), 'veg', [])).toBe(true);
    expect(matchesFilters(dish(['non_veg']), 'veg', [])).toBe(false);
    expect(matchesFilters(dish(['egg']), 'veg', [])).toBe(false);
    expect(matchesFilters(dish([]), 'veg', [])).toBe(false); // unmarked: not confirmed vegetarian
  });

  it('non-veg shows meat, fish and egg dishes', () => {
    expect(matchesFilters(dish(['non_veg']), 'non_veg', [])).toBe(true);
    expect(matchesFilters(dish(['egg']), 'non_veg', [])).toBe(true);
    expect(matchesFilters(dish(['veg']), 'non_veg', [])).toBe(false);
  });

  it('hides dishes containing an avoided allergen', () => {
    expect(matchesFilters(dish(['veg'], ['milk', 'gluten']), 'all', ['milk'])).toBe(false);
    expect(matchesFilters(dish(['veg'], ['gluten']), 'veg', ['milk', 'peanuts'])).toBe(true);
  });
});
