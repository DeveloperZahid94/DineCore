import type { PublicMenuItem } from '@dinecore/contracts';

export type Diet = 'veg' | 'vegan' | 'egg' | 'non_veg';
export const DIET_TAGS: readonly string[] = ['veg', 'vegan', 'egg', 'non_veg'];
export const DIET_LABEL: Record<Diet, string> = { veg: 'Vegetarian', vegan: 'Vegan', egg: 'Contains egg', non_veg: 'Non-vegetarian' };

/** A dish's diet mark, or null when the restaurant has not marked it. */
export function dietOf(item: Pick<PublicMenuItem, 'tags'>): Diet | null {
  const t = item.tags as readonly string[];
  if (t.includes('vegan')) return 'vegan';
  if (t.includes('veg')) return 'veg';
  if (t.includes('egg')) return 'egg';
  if (t.includes('non_veg')) return 'non_veg';
  return null;
}
