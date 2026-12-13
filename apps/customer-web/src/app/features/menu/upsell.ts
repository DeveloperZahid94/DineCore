import type { GuestSuggestion, PublicMenu, PublicMenuItem } from '@dinecore/contracts';
import type { CartLine } from '../../state/cart.store';
import { DESSERT, DRINK, isCategory } from './concierge.service';

export type Upsell =
  | { kind: 'dish'; item: PublicMenuItem; reason: string }
  | { kind: 'addon'; item: PublicMenuItem; lineKey: string; optionId: string; optionName: string; optionPrice: string; reason: string };

/** Can this dish go straight into the cart, without choosing a size or required option? */
export const isQuickAdd = (item: PublicMenuItem) => item.variants.length <= 1 && item.addOnGroups.every((g) => g.minSelect === 0);

/**
 * "Complete your meal" for the cart, most relevant first:
 *   1. one popular extra for a dish already in the cart ("Most guests add Garlic naan")
 *   2. dishes other tables here ordered together with what is in the cart (server data)
 *   3. a drink / a dessert when the order has none (best sellers first)
 * Only available dishes that pass the guest's filters; never something already in the cart.
 */
export function buildUpsells(
  menu: PublicMenu,
  lines: readonly CartLine[],
  together: readonly GuestSuggestion[],
  allowed: (item: PublicMenuItem) => boolean = () => true,
  maxDishes = 3,
): Upsell[] {
  if (lines.length === 0) return [];
  const byId = new Map(menu.items.map((i) => [i.id, i]));
  const inCart = new Set(lines.map((l) => l.itemId));
  const ok = (i: PublicMenuItem | undefined): i is PublicMenuItem => !!i && i.available && !inCart.has(i.id) && allowed(i);
  const out: Upsell[] = [];

  // 1. Popular extra for a dish in the cart.
  for (const line of lines) {
    const item = byId.get(line.itemId);
    if (!item) continue;
    const opt = item.popularAddOnIds
      .map((id) => ({ id, group: item.addOnGroups.find((g) => g.options.some((o) => o.id === id)) }))
      .find(({ id, group }) => group && !line.addOnIds.includes(id) &&
        line.addOnIds.filter((x) => group.options.some((o) => o.id === x)).length < group.maxSelect);
    const option = opt?.group?.options.find((o) => o.id === opt.id);
    if (option) {
      out.push({ kind: 'addon', item, lineKey: line.key, optionId: option.id, optionName: option.name, optionPrice: option.price,
                 reason: `Most guests add ${option.name} to ${item.name}` });
      break;
    }
  }

  // 2. Ordered together, then 3. course gaps.
  const dishes: Upsell[] = [];
  const push = (item: PublicMenuItem | undefined, reason: string) => {
    if (ok(item) && !dishes.some((d) => d.item.id === item.id)) dishes.push({ kind: 'dish', item, reason });
  };
  for (const s of together) push(byId.get(s.itemId), 'Often ordered together');

  const cartItems = lines.map((l) => byId.get(l.itemId)).filter((i): i is PublicMenuItem => !!i);
  const best = (pattern: RegExp) =>
    menu.items
      .filter((i) => ok(i) && isCategory(menu, i, pattern))
      .sort((a, b) => (a.popularRank ?? 99) - (b.popularRank ?? 99))[0];
  if (!cartItems.some((i) => isCategory(menu, i, DRINK))) push(best(DRINK), 'Add a drink');
  if (!cartItems.some((i) => isCategory(menu, i, DESSERT))) push(best(DESSERT), 'Save room for dessert');

  return [...out, ...dishes.slice(0, maxDishes)];
}
