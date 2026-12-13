/**
 * Phone numbers for WhatsApp, in E.164 ("+923001234567").
 *
 * Accepts what people actually type: "+92 300 1234567", "0092-300-1234567",
 * "0300 1234567" (local, the restaurant's country code is added) or
 * "3001234567". Returns null when it cannot be a valid number.
 */
export function toE164(input: string | null | undefined, defaultCountryCode: string): string | null {
  if (!input) return null;
  const raw = input.trim();
  if (!/^[0-9+()\-.\s]{6,24}$/.test(raw)) return null;
  const plus = raw.startsWith('+');
  let digits = raw.replace(/\D/g, '');
  const cc = defaultCountryCode.replace(/\D/g, '');
  if (plus) {
    // already international
  } else if (digits.startsWith('00')) {
    digits = digits.slice(2);
  } else if (digits.startsWith('0')) {
    digits = cc + digits.replace(/^0+/, '');
  } else if (!digits.startsWith(cc) || digits.length <= 10) {
    digits = cc + digits;
  }
  return /^[1-9]\d{7,14}$/.test(digits) ? `+${digits}` : null;
}

/** "+923001234567" -> "…4567" (what logs and screens show). */
export const phoneHint = (e164: string): string => `…${e164.slice(-4)}`;
