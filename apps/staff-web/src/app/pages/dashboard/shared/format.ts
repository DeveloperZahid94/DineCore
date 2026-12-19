import { formatMoney, signedMinor } from '@dinecore/domain';

/** Safe minor-units conversion for decimal strings coming from the API (negative amounts included). */
export function minor(value: string | number | null | undefined): number {
  if (value === null || value === undefined || value === '') return 0;
  try {
    return signedMinor(String(value));
  } catch {
    return Math.round(Number(value) * 100) || 0;
  }
}

export function money(value: string | number | null | undefined, currency: string, locale: string): string {
  return formatMoney(minor(value), currency, locale);
}

/** 1,284 / 12.9K / 4.2M */
export function compact(n: number, locale = 'en'): string {
  return new Intl.NumberFormat(locale, { notation: Math.abs(n) >= 10_000 ? 'compact' : 'standard', maximumFractionDigits: 1 }).format(n);
}

/** Today's date (YYYY-MM-DD) in an IANA time zone. */
export function todayIn(timeZone: string, offsetDays = 0): string {
  const d = new Date(Date.now() + offsetDays * 86_400_000);
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

export function relativeTime(iso: string | null | undefined): string {
  if (!iso) return 'Never';
  const diff = (Date.now() - new Date(iso).getTime()) / 1000;
  const rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
  if (diff < 60) return 'Just now';
  if (diff < 3600) return rtf.format(-Math.round(diff / 60), 'minute');
  if (diff < 86_400) return rtf.format(-Math.round(diff / 3600), 'hour');
  if (diff < 2_592_000) return rtf.format(-Math.round(diff / 86_400), 'day');
  return new Date(iso).toLocaleDateString();
}
