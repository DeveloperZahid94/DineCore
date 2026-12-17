import { signal } from '@angular/core';
import { pageCount, pageWindow, paged } from './pager';

describe('pageWindow', () => {
  it('shows every page when there are few', () => {
    expect(pageWindow(1, 1)).toEqual([1]);
    expect(pageWindow(2, 4)).toEqual([1, 2, 3, 4]);
  });
  it('keeps first, last and the pages around the current one', () => {
    expect(pageWindow(1, 20)).toEqual([1, 2, null, 20]);
    expect(pageWindow(10, 20)).toEqual([1, null, 9, 10, 11, null, 20]);
    expect(pageWindow(20, 20)).toEqual([1, null, 19, 20]);
  });
  it('never hides a single page behind "…"', () => {
    expect(pageWindow(4, 20)).toEqual([1, 2, 3, 4, 5, null, 20]);
  });
  it('counts pages', () => {
    expect(pageCount(0, 25)).toBe(1);
    expect(pageCount(25, 25)).toBe(1);
    expect(pageCount(26, 25)).toBe(2);
  });
});

describe('paged', () => {
  const rows = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

  it('shows 15 rows a page and keeps the page when the data refreshes', () => {
    const data = signal(rows(40));
    const p = paged(() => data());
    expect(p.items()).toEqual(rows(15));
    p.go(3);
    expect(p.items()).toEqual([31, 32, 33, 34, 35, 36, 37, 38, 39, 40]);
    data.set(rows(41));
    expect(p.page()).toBe(3);
  });

  it('steps back when the page is gone, and starts again after a new search', () => {
    const data = signal(rows(40));
    const search = signal('');
    const p = paged(() => data(), () => search());
    p.go(3);
    data.set(rows(20));
    expect(p.page()).toBe(2);
    search.set('x');
    expect(p.page()).toBe(1);
  });

  it('copes with data that is not loaded yet', () => {
    const p = paged<number>(() => null);
    expect(p.items()).toEqual([]);
    expect(p.total()).toBe(0);
  });
});
