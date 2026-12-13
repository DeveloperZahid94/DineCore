import { Injectable, inject } from '@angular/core';
import type { PublicMenu, PublicMenuItem } from '@dinecore/contracts';
import { toMinor } from '@dinecore/domain';
import { GuestStore } from '../../state/guest.store';

export interface ConciergeAnswer {
  text: string;
  items: PublicMenuItem[];
  source: 'ai' | 'device';
}

export const isCategory = (menu: PublicMenu, item: PublicMenuItem, pattern: RegExp) =>
  pattern.test(menu.categories.find((c) => c.id === item.categoryId)?.name ?? '');
export const DESSERT = /dessert|sweet|cake|ice/i;
export const DRINK = /drink|beverage|bar|juice|shake|coffee|tea|mocktail/i;

/**
 * Menu concierge. Live tables ask Claude through the API (server-side key,
 * answers constrained to real menu items). If AI is not configured or
 * unreachable, an on-device intent matcher answers instead, so guests always
 * get help.
 */
@Injectable({ providedIn: 'root' })
export class ConciergeService {
  private readonly guest = inject(GuestStore);

  async ask(question: string, menu: PublicMenu): Promise<ConciergeAnswer> {
    if (this.guest.mode() === 'live') {
      try {
        const res = await this.guest.concierge(question);
        const items = res.itemIds
          .map((id) => menu.items.find((i) => i.id === id))
          .filter((i): i is PublicMenuItem => !!i && i.available);
        return { text: res.text, items, source: 'ai' };
      } catch {
        /* fall back to on-device suggestions */
      }
    }
    await new Promise((r) => setTimeout(r, 450));
    return { ...this.local(question, menu), source: 'device' };
  }

  /** "Pairs well with" suggestion for the item sheet. */
  pairingFor(item: PublicMenuItem, menu: PublicMenu): PublicMenuItem | undefined {
    const available = menu.items.filter((i) => i.available && i.id !== item.id);
    const drink = available.find((i) => isCategory(menu, i, DRINK));
    const dessert = available.find((i) => isCategory(menu, i, DESSERT));
    if (isCategory(menu, item, DRINK)) return dessert;
    if (isCategory(menu, item, DESSERT)) return drink;
    return item.tags.includes('spicy') ? (drink ?? dessert) : (dessert ?? drink);
  }

  private local(question: string, menu: PublicMenu): Omit<ConciergeAnswer, 'source'> {
    const q = question.toLowerCase();
    let items = menu.items.filter((i) => i.available);
    const reasons: string[] = [];

    const budget = /(?:under|below|less than|max|<)\s*(?:rs\.?|pkr|\$|usd)?\s*([\d,]+)/.exec(q);
    if (budget) {
      const limit = toMinor(budget[1].replace(/,/g, ''));
      items = items.filter((i) => toMinor(i.basePrice) <= limit);
      reasons.push(`under ${budget[1]}`);
    }
    if (/spic|hot|fire|chilli|chili/.test(q)) {
      items = items.filter((i) => i.tags.includes('spicy'));
      reasons.push('with a kick of heat');
    }
    if (/vegan|plant/.test(q)) {
      items = items.filter((i) => i.tags.includes('vegan'));
      reasons.push('fully plant-based');
    } else if (/veg|vegetarian|no meat/.test(q)) {
      items = items.filter((i) => i.tags.includes('veg') || i.tags.includes('vegan'));
      reasons.push('vegetarian');
    }
    if (/light|healthy|low cal|fresh|diet/.test(q)) {
      items = items.filter((i) => (i.calories ?? 9999) <= 650);
      reasons.push('light and fresh');
    }
    if (/sweet|dessert|sugar/.test(q)) {
      items = items.filter((i) => isCategory(menu, i, DESSERT));
      reasons.push('to satisfy a sweet tooth');
    }
    if (/drink|thirst|mocktail|beverage/.test(q)) {
      items = items.filter((i) => isCategory(menu, i, DRINK));
      reasons.push('to sip on');
    }
    if (/quick|fast|hurry/.test(q)) {
      items = items.filter((i) => (i.prepMinutes ?? 99) <= 12);
      reasons.push('ready in about 10 minutes');
    }
    if (/share|group|friends|family/.test(q)) {
      items = items.filter((i) => i.variants.length > 1);
      reasons.push('great for sharing');
    }
    if (/surprise|recommend|best|popular|chef/.test(q) && reasons.length === 0) {
      items = items.filter((i) => i.tags.includes('chef_pick'));
      reasons.push("our chef's personal favourites");
    }

    const picks = items.slice(0, 3);
    if (picks.length === 0) {
      return {
        text: "I couldn't find an exact match for that — here are tonight's most-loved dishes instead.",
        items: menu.items.filter((i) => i.available && i.tags.includes('chef_pick')).slice(0, 3),
      };
    }
    const why = reasons.length ? reasons.join(', ') : 'that I think you will love';
    return {
      text: `Here ${picks.length === 1 ? 'is a dish' : `are ${picks.length} dishes`} ${why}. Tap one to customise it.`,
      items: picks,
    };
  }
}
