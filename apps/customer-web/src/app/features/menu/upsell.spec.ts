import type { PublicMenu, PublicMenuItem } from '@dinecore/contracts';
import type { CartLine } from '../../state/cart.store';
import { buildUpsells, isQuickAdd } from './upsell';

const item = (id: string, categoryId: string, extra: Partial<PublicMenuItem> = {}): PublicMenuItem => ({
  id, categoryId, name: id, description: '', imageUrl: null, modelUrl: null, basePrice: '100', tags: [], allergens: [],
  popularRank: null, popularAddOnIds: [], prepMinutes: null, calories: null, variants: [], addOnGroups: [], available: true, ...extra,
});
const tikka = item('tikka', 'grill', {
  popularAddOnIds: ['naan'],
  addOnGroups: [{ id: 'bread', name: 'Bread', minSelect: 0, maxSelect: 1, options: [{ id: 'naan', name: 'Garlic naan', price: '180' }] }],
});
const menu: PublicMenu = {
  restaurant: { name: 'R', tagline: null, currency: 'PKR', locale: 'en', brandColor: null, logoUrl: null },
  table: { label: '1', branchName: 'Main' },
  categories: [{ id: 'grill', name: 'Grill', icon: null }, { id: 'drinks', name: 'Drinks', icon: null }, { id: 'sweet', name: 'Desserts', icon: null }],
  items: [
    tikka,
    item('raita', 'grill'),
    item('lassi', 'drinks', { popularRank: 2 }),
    item('cola', 'drinks', { popularRank: 1 }),
    item('kheer', 'sweet'),
  ],
} as PublicMenu;
const line = (itemId: string, addOnIds: string[] = []): CartLine => ({
  key: itemId + addOnIds.join(), itemId, name: itemId, imageUrl: null, variantId: null, variantName: null,
  addOnIds, addOnNames: [], note: '', quantity: 1, unitMinor: 10000,
});

describe('buildUpsells', () => {
  it('suggests nothing for an empty cart', () => expect(buildUpsells(menu, [], [])).toEqual([]));

  it('offers the popular extra first, then ordered-together, then a best-selling drink and a dessert', () => {
    const ups = buildUpsells(menu, [line('tikka')], [{ itemId: 'raita', tables: 4 }]);
    expect(ups.map((u) => (u.kind === 'addon' ? `addon:${u.optionId}` : u.item.id))).toEqual(['addon:naan', 'raita', 'cola', 'kheer']);
  });

  it('skips the extra once chosen, and courses the order already has', () => {
    const ups = buildUpsells(menu, [line('tikka', ['naan']), line('lassi')], []);
    expect(ups.map((u) => u.item.id)).toEqual(['kheer']);
  });

  it('never suggests what the guest filtered out or what is sold out', () => {
    const soldOut = { ...menu, items: menu.items.map((i) => (i.id === 'cola' ? { ...i, available: false } : i)) } as PublicMenu;
    const ups = buildUpsells(soldOut, [line('tikka', ['naan'])], [], (i) => i.id !== 'kheer');
    expect(ups.map((u) => u.item.id)).toEqual(['lassi']);
  });
});

describe('isQuickAdd', () => {
  it('is true only without sizes or required choices', () => {
    expect(isQuickAdd(menu.items[1])).toBe(true);
    expect(isQuickAdd(item('x', 'grill', { variants: [{ id: 'a', name: 'S', price: '1' }, { id: 'b', name: 'L', price: '2' }] }))).toBe(false);
    expect(isQuickAdd(item('y', 'grill', { addOnGroups: [{ id: 'g', name: 'G', minSelect: 1, maxSelect: 1, options: [] }] }))).toBe(false);
  });
});
