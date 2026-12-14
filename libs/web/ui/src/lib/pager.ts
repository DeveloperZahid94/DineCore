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
