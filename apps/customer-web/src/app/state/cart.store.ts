import { Injectable, computed, signal } from '@angular/core';
import type { PublicMenuItem } from '@dinecore/contracts';
import { toMinor } from '@dinecore/domain';

export interface CartLine {
  key: string;
  itemId: string;
  name: string;
  imageUrl: string | null;
  variantId: string | null;
  variantName: string | null;
  addOnIds: string[];
  addOnNames: string[];
  note: string;
  quantity: number;
  unitMinor: number; // preview only — the server recalculates every price
}

const STORAGE_KEY = 'dc.cart.v1';
const SESSION_KEY = 'dc.cart.session';

/** Price preview for an item configuration, in minor units. */
export function unitPriceMinor(
  item: PublicMenuItem,
  variantId: string | null,
  addOnIds: readonly string[],
): number {
  const variant = item.variants.find((v) => v.id === variantId);
  const base = toMinor(variant?.price ?? item.basePrice);
  const extras = item.addOnGroups
    .flatMap((g) => g.options)
    .filter((o) => addOnIds.includes(o.id))
    .reduce((sum, o) => sum + toMinor(o.price), 0);
  return base + extras;
}

@Injectable({ providedIn: 'root' })
export class CartStore {
  private readonly _lines = signal<CartLine[]>(this.restore());

  readonly lines = this._lines.asReadonly();
  readonly count = computed(() =>
    this._lines().reduce((n, l) => n + l.quantity, 0),
  );
  readonly totalMinor = computed(() =>
    this._lines().reduce((s, l) => s + l.unitMinor * l.quantity, 0),
  );
  /** Bumps on every add, so the UI can play a "added" micro-animation. */
  readonly pulse = signal(0);

  add(
    item: PublicMenuItem,
    opts: {
      variantId: string | null;
      addOnIds: string[];
      note: string;
      quantity: number;
    },
  ) {
    const addOnIds = [...opts.addOnIds].sort();
    const note = opts.note.trim().slice(0, 200);
    const key = [item.id, opts.variantId ?? '-', addOnIds.join('+'), note].join(
      '|',
    );
    const options = item.addOnGroups.flatMap((g) => g.options);

    this._lines.update((lines) => {
      const existing = lines.find((l) => l.key === key);
      if (existing) {
        return lines.map((l) =>
          l.key === key
            ? { ...l, quantity: Math.min(l.quantity + opts.quantity, 50) }
            : l,
        );
      }
      return [
        ...lines,
        {
          key,
          itemId: item.id,
          name: item.name,
          imageUrl: item.imageUrl,
          variantId: opts.variantId,
          variantName:
            item.variants.find((v) => v.id === opts.variantId)?.name ?? null,
          addOnIds,
          addOnNames: options
            .filter((o) => addOnIds.includes(o.id))
            .map((o) => o.name),
          note,
          quantity: opts.quantity,
          unitMinor: unitPriceMinor(item, opts.variantId, addOnIds),
        },
      ];
    });
    this.pulse.update((n) => n + 1);
    this.persist();
  }

  /**
   * Upsell: add one extra (e.g. "Garlic naan") to a dish already in the cart.
   * Respects the add-on group's limit; returns false if there is no room.
   */
  addOption(key: string, item: PublicMenuItem, optionId: string): boolean {
    const line = this._lines().find((l) => l.key === key);
    const group = item.addOnGroups.find((g) => g.options.some((o) => o.id === optionId));
    if (!line || !group || line.addOnIds.includes(optionId)) return false;
    const chosen = line.addOnIds.filter((id) => group.options.some((o) => o.id === id)).length;
    if (chosen >= group.maxSelect) return false;
    this._lines.update((lines) => lines.filter((l) => l.key !== key));
    this.add(item, { variantId: line.variantId, addOnIds: [...line.addOnIds, optionId], note: line.note, quantity: line.quantity });
    return true;
  }

  setQuantity(key: string, quantity: number) {
    this._lines.update((lines) =>
      quantity <= 0
        ? lines.filter((l) => l.key !== key)
        : lines.map((l) =>
            l.key === key ? { ...l, quantity: Math.min(quantity, 50) } : l,
          ),
    );
    this.persist();
  }

  /** A cart belongs to one table session: switching tables starts a fresh cart. */
  bindSession(sessionId: string) {
    try {
      if (sessionStorage.getItem(SESSION_KEY) !== sessionId) {
        sessionStorage.setItem(SESSION_KEY, sessionId);
        this.clear();
      }
    } catch {
      /* storage unavailable */
    }
  }

  clear() {
    this._lines.set([]);
    this.persist();
  }

  private persist() {
    try {
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify(this._lines()));
    } catch {
      /* storage unavailable (private mode) — cart still works in memory */
    }
  }

  private restore(): CartLine[] {
    try {
      const raw = sessionStorage.getItem(STORAGE_KEY);
      return raw ? (JSON.parse(raw) as CartLine[]) : [];
    } catch {
      return [];
    }
  }
}
