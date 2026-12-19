/**
 * Money helpers. All arithmetic happens in integer minor units (e.g. paisa,
 * cents) to avoid floating-point errors. The SERVER is authoritative for every
 * price and total; the client uses these only to preview.
 */

/** "1250.5" -> 125050. Throws on malformed input. */
export function toMinor(amount: string): number {
  const m = /^(\d{1,10})(?:\.(\d{1,2}))?$/.exec(amount.trim());
  if (!m) throw new Error(`Invalid money amount: ${amount}`);
  return Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
}

/** 125050 -> "1250.50" */
export function fromMinor(minor: number): string {
  if (!Number.isSafeInteger(minor) || minor < 0)
    throw new Error(`Invalid minor amount: ${minor}`);
  return `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, '0')}`;
}

/** Locale-aware display, e.g. formatMoney(125050, 'PKR', 'en-PK') -> "Rs 1,250.50" */
export function formatMoney(
  minor: number,
  currency: string,
  locale = 'en',
): string {
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency,
    minimumFractionDigits: minor % 100 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(minor / 100);
}

/** Exact minor units of a decimal string that may be negative (an overdrawn account, a loss). "" -> 0. */
export function signedMinor(value: string | null | undefined): number {
  const v = (value ?? '').trim();
  if (!v) return 0;
  return v.startsWith('-') ? -toMinor(v.slice(1)) : toMinor(v);
}

/** -125050 -> "-1250.50" */
export function signedFromMinor(minor: number): string {
  return (minor < 0 ? '-' : '') + fromMinor(Math.abs(minor));
}

/** A rate or percentage without trailing zeros: "16.00" -> "16", "7.50" -> "7.5", "15" -> "15". */
export function rateLabel(rate: string): string {
  return rate.includes('.') ? rate.replace(/\.?0+$/, '') : rate;
}
