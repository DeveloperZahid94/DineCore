import type { ReportHead } from '@dinecore/contracts';
import { csvCell } from '../../dashboard/shared/csv';
import { signedMinor } from '@dinecore/domain';

export { signedFromMinor, signedMinor } from '@dinecore/domain';

/** 2,300.00 (amounts in a report carry no symbol: the currency is stated once, in the header). */
export function amount(value: string | number | null | undefined, locale = 'en'): string {
  const n = typeof value === 'number' ? Math.round(value * 100) : signedMinor(value);
  return new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n / 100);
}

export function isNegative(value: string | null | undefined): boolean {
  return signedMinor(value) < 0;
}

/** "Dec 2026" for a YYYY-MM-DD month start. */
export function monthLabel(iso: string): string {
  return new Intl.DateTimeFormat('en', { month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${iso.slice(0, 10)}T00:00:00Z`));
}

/** "Fri 18 Dec 2026" for a YYYY-MM-DD day. */
export function dayLabel(iso: string): string {
  return new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
    .format(new Date(`${iso.slice(0, 10)}T00:00:00Z`));
}

export function periodLabel(from: string, to: string): string {
  const f = (iso: string) => new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
    .format(new Date(`${iso}T00:00:00Z`));
  return from === to ? f(from) : `${f(from)} – ${f(to)}`;
}

export const METHOD_LABEL: Record<string, string> = { cash: 'Cash', bank: 'Bank', card: 'Card', wallet: 'Wallet', advance: 'Supplier advance' };

export interface CsvSection { title?: string; headers: string[]; rows: unknown[][] }

/**
 * One CSV per report, Excel-friendly (UTF-8 BOM): who and what it is about first, then each
 * section with its own headings. Amounts are plain decimals, so they add up in a spreadsheet.
 */
export function downloadReportCsv(slug: string, title: string, head: ReportHead, sections: CsvSection[]) {
  const lines: unknown[][] = [
    [title],
    [head.restaurant],
    ...(head.taxNumber ? [[`${head.taxLabel || 'Tax number'}: ${head.taxNumber}`]] : []),
    [`Branches: ${head.allBranches ? 'All branches' : head.branches.join(', ')}`],
    [`Period: ${head.from} to ${head.to}`],
    [`Amounts in ${head.currency}`],
    [`Generated: ${new Date(head.generatedAt).toLocaleString()}`],
  ];
  for (const s of sections) {
    lines.push([]);
    if (s.title) lines.push([s.title]);
    lines.push(s.headers, ...s.rows);
  }
  const text = lines.map((r) => r.map(csvCell).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob(['﻿' + text], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `${head.restaurant.replace(/[^\w]+/g, '-').toLowerCase()}-${slug}-${head.from}_to_${head.to}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Plain black-on-white styles for the printed copy (Print → Save as PDF). */
export const PRINT_CSS = `
  @page { size: A4; margin: 12mm; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 10.5pt/1.4 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #111; background: #fff; }
  .no-print, button, select, input { display: none !important; }
  .rpt-print-head { display: block !important; border-bottom: 2px solid #111; padding-bottom: 8px; margin-bottom: 14px; }
  .rpt-print-head h1 { margin: 0; font-size: 16pt; }
  .rpt-print-head .who { font-weight: 700; font-size: 12pt; }
  .rpt-print-head p { margin: 2px 0; color: #333; }
  h2 { font-size: 11.5pt; margin: 16px 0 6px; }
  .rpt-note { color: #444; font-size: 9pt; margin: 4px 0; }
  .rpt-summary { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; margin: 0 0 10px; }
  .rpt-summary div { border: 1px solid #bbb; padding: 6px 8px; }
  .rpt-summary span { display: block; font-size: 8.5pt; color: #444; }
  .rpt-summary strong { font-size: 11pt; }
  table { width: 100%; border-collapse: collapse; margin: 0 0 8px; page-break-inside: auto; }
  thead { display: table-header-group; }
  tr { page-break-inside: avoid; }
  th, td { border-bottom: 1px solid #ccc; padding: 4px 6px; text-align: left; vertical-align: top; }
  th { font-size: 8.5pt; text-transform: uppercase; letter-spacing: .03em; border-bottom: 1.5px solid #111; }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  tfoot td, tr.total td { font-weight: 700; border-top: 1.5px solid #111; border-bottom: 3px double #111; }
  tr.sub td { font-weight: 700; background: #f2f2f2; }
  .neg { color: #b00; }
  .rpt-badge { font-size: 8pt; border: 1px solid #999; padding: 0 4px; border-radius: 3px; }
`;
