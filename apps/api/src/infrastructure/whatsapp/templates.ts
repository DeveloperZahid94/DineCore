import { formatMoney, toMinor } from '@dinecore/domain';
import type { WhatsAppKind } from '@dinecore/contracts';

export type MessageKind = WhatsAppKind | 'test';
export type Params = Record<string, unknown>;

const str = (v: unknown) => (v == null ? '' : String(v));
const money = (amount: unknown, currency: unknown) => {
  try {
    return formatMoney(toMinor(str(amount) || '0'), str(currency) || 'PKR');
  } catch {
    return `${str(currency)} ${str(amount)}`;
  }
};

/**
 * Ordered template variables ({{1}}, {{2}}, …) for each message. Restaurants
 * create approved templates in Meta / Twilio with exactly these variables; the
 * Settings screen lists them.
 */
export const TEMPLATE_VARIABLES: Record<WhatsAppKind, { label: string; vars: string[] }> = {
  order_confirmed: { label: 'Order received', vars: ['Restaurant', 'Order number', 'Table', 'Minutes until ready'] },
  order_ready: { label: 'Order ready', vars: ['Restaurant', 'Order number', 'Table'] },
  order_cancelled: { label: 'Order cancelled', vars: ['Restaurant', 'Order number', 'Reason'] },
  receipt: { label: 'Receipt', vars: ['Restaurant', 'Bill number', 'Total paid', 'Date and time'] },
  reservation_confirmed: { label: 'Booking confirmed', vars: ['Restaurant', 'Guest name', 'Date and time', 'Party size'] },
  reservation_cancelled: { label: 'Booking cancelled', vars: ['Restaurant', 'Guest name', 'Date and time'] },
};

/** Values for the approved template, in TEMPLATE_VARIABLES order. */
export function templateValues(kind: MessageKind, p: Params): string[] {
  switch (kind) {
    case 'order_confirmed': return [str(p['restaurant']), str(p['orderNumber']), str(p['table']), str(p['minutes'])];
    case 'order_ready': return [str(p['restaurant']), str(p['orderNumber']), str(p['table'])];
    case 'order_cancelled': return [str(p['restaurant']), str(p['orderNumber']), str(p['reason']) || '—'];
    case 'receipt': return [str(p['restaurant']), str(p['billNumber']), money(p['total'], p['currency']), str(p['date'])];
    case 'reservation_confirmed': return [str(p['restaurant']), str(p['name']), str(p['when']), str(p['partySize'])];
    case 'reservation_cancelled': return [str(p['restaurant']), str(p['name']), str(p['when'])];
    default: return [str(p['restaurant'])];
  }
}

/**
 * Plain-text version: used by the developer provider, by Twilio/Meta when no
 * template is set (only delivered inside WhatsApp's 24-hour reply window), and
 * as the readable preview. Always ends with the stop link.
 */
export function renderText(kind: MessageKind, p: Params, stopUrl: string | null): string {
  const r = str(p['restaurant']);
  let body: string;
  switch (kind) {
    case 'order_confirmed':
      body = `✅ ${r}: we've got your order #${str(p['orderNumber'])} for table ${str(p['table'])}. It should be ready in about ${str(p['minutes'])} min.`;
      break;
    case 'order_ready':
      body = `🍽️ ${r}: order #${str(p['orderNumber'])} is ready and on its way to table ${str(p['table'])}. Enjoy!`;
      break;
    case 'order_cancelled':
      body = `${r}: order #${str(p['orderNumber'])} was cancelled${p['reason'] ? ` (${str(p['reason'])})` : ''}. Please ask your waiter if this is unexpected.`;
      break;
    case 'receipt': {
      const items = Array.isArray(p['items']) ? (p['items'] as { d: string; q: number; t: string }[]) : [];
      const charges = Array.isArray(p['charges']) ? (p['charges'] as { n: string; a: string }[]) : [];
      const lines = [
        `🧾 ${r} — receipt ${str(p['billNumber'])}`,
        `Table ${str(p['table'])} · ${str(p['date'])}`,
        '',
        ...items.map((i) => `${i.q}× ${i.d}  ${money(i.t, p['currency'])}`),
        ...(charges.length ? ['', ...charges.map((c) => `${c.n}  ${money(c.a, p['currency'])}`)] : []),
        '',
        `Total paid: ${money(p['total'], p['currency'])}`,
        'Thank you for dining with us!',
      ];
      body = lines.join('\n');
      break;
    }
    case 'reservation_confirmed':
      body = `📅 ${r}: your table for ${str(p['partySize'])} is booked for ${str(p['when'])}, ${str(p['name'])}. See you then!`;
      break;
    case 'reservation_cancelled':
      body = `${r}: your booking for ${str(p['when'])} has been cancelled, ${str(p['name'])}.`;
      break;
    default:
      body = `✅ ${r}: WhatsApp notifications are set up correctly.`;
  }
  return stopUrl ? `${body}\n\nStop these messages: ${stopUrl}` : body;
}
