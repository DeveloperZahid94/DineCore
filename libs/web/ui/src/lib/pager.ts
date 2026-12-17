import { computed, linkedSignal, type Signal } from '@angular/core';

/** Page numbers to show: first, last, and a window around the current page, with gaps (null) between. */
export function pageWindow(page: number, pages: number, around = 1): (number | null)[] {
  if (pages <= 1) return [1];
  const keep = new Set<number>([1, pages]);
  for (let p = page - around; p <= page + around; p++) if (p >= 1 && p <= pages) keep.add(p);
  // Avoid a lonely gap of one page: show it instead of "…".
  const sorted = [...keep].sort((a, b) => a - b);
  const out: (number | null)[] = [];
  sorted.forEach((p, i) => {
    const prev = sorted[i - 1];
    if (prev !== undefined && p - prev === 2) out.push(prev + 1);
    else if (prev !== undefined && p - prev > 2) out.push(null);
    out.push(p);
  });
  return out;
}

export const pageCount = (total: number, size: number) => Math.max(1, Math.ceil(total / Math.max(size, 1)));

/** Rows per page on every list. */
export const PAGE_SIZE = 15;

export interface Paged<T> {
  /** The rows of the current page. */
  readonly items: Signal<readonly T[]>;
  readonly total: Signal<number>;
  readonly page: Signal<number>;
  readonly size: number;
  go(page: number): void;
}

/**
 * Pages a list that is already loaded. Data that refreshes keeps the page;
 * `resetOn` (a search or filter) goes back to page 1. Show it with <dc-pages [of]="…" />.
 */
export function paged<T>(rows: () => readonly T[] | null | undefined, resetOn: () => unknown = () => null, size = PAGE_SIZE): Paged<T> {
  const total = computed(() => rows()?.length ?? 0);
  const wanted = linkedSignal({ source: resetOn, computation: () => 1 });
  // Removing rows can leave the wanted page empty: show the last one that has any.
  const page = computed(() => Math.min(wanted(), pageCount(total(), size)));
  return { total, page, size, items: computed(() => (rows() ?? []).slice((page() - 1) * size, page() * size)), go: (p) => wanted.set(p) };
}
