/** Shapes shared by the Floor page, its reservations panel and the plan. */

export type PlanShape = 'square' | 'round' | 'rect';

/** One table as drawn on the plan. Positions are percent of the canvas (null = not placed yet). */
export interface PlanTable {
  id: string;
  label: string;
  seats: number;
  shape: PlanShape;
  x: number | null;
  y: number | null;
  /** Colour key, e.g. free / occupied / reserved / ready / bill / linked. */
  state: string;
  /** Short second line, e.g. "42m" or "19:30". */
  meta?: string;
  /** Main table this one is merged with (a line is drawn between them). */
  linkedToId?: string | null;
  inactive?: boolean;
  /** Longer than usual at the table. */
  alert?: boolean;
  ariaLabel?: string;
}

/** Tables without a saved position are laid out in a tidy grid. */
export function autoPlace(tables: readonly PlanTable[]): Map<string, { x: number; y: number }> {
  const out = new Map<string, { x: number; y: number }>();
  const unplaced = tables.filter((t) => t.x == null || t.y == null);
  const cols = Math.max(1, Math.ceil(Math.sqrt(unplaced.length * 1.6)));
  const rows = Math.max(1, Math.ceil(unplaced.length / cols));
  unplaced.forEach((t, i) => out.set(t.id, { x: ((i % cols) + 0.5) * (100 / cols), y: (Math.floor(i / cols) + 0.5) * (100 / rows) }));
  for (const t of tables) if (t.x != null && t.y != null) out.set(t.id, { x: t.x, y: t.y });
  return out;
}


export interface Reservation {
  id: string;
  guestName: string;
  guestPhone: string | null;
  partySize: number;
  startsAt: string;
  durationMinutes: number;
  status: 'booked' | 'seated' | 'cancelled' | 'no_show';
  note: string | null;
  tableId: string | null;
  tableLabel: string | null;
  tableSeats: number | null;
  sessionId: string | null;
  version: number;
  /** Booking messages go to the guest on WhatsApp (they agreed). */
  whatsapp: boolean;
}

export interface TableMove {
  id: string;
  kind: 'transfer' | 'merge' | 'split' | 'order_move';
  at: string;
  reason: string | null;
  fromTable: string;
  toTable: string;
  orderId: string | null;
  orderNumber: number | null;
  movedBy: string | null;
}

/** Offset (ms) of `timeZone` from UTC at the given instant. */
function tzOffset(utcMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(utcMs));
  const n = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute'), n('second')) - utcMs;
}

/**
 * Wall-clock date + time in the branch's timezone -> ISO instant.
 * ("2026-12-13", "19:30", "Asia/Karachi") -> "2026-12-13T14:30:00.000Z"
 */
export function zonedToIso(date: string, time: string, timeZone: string): string {
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm] = time.split(':').map(Number);
  const wall = Date.UTC(y, m - 1, d, hh, mm);
  let utc = wall - tzOffset(wall, timeZone);
  utc = wall - tzOffset(utc, timeZone); // second pass settles DST edges
  return new Date(utc).toISOString();
}

/** ISO instant -> { date: "YYYY-MM-DD", time: "HH:mm" } on the branch's clock. */
export function isoToZoned(iso: string, timeZone: string): { date: string; time: string } {
  const p = new Intl.DateTimeFormat('en-CA', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(new Date(iso));
  const v = (t: string) => p.find((x) => x.type === t)?.value ?? '';
  return { date: `${v('year')}-${v('month')}-${v('day')}`, time: `${v('hour')}:${v('minute')}` };
}

/** Minutes from now until `iso` (negative when it has passed). */
export function minutesUntil(iso: string, nowMs: number): number {
  return Math.round((new Date(iso).getTime() - nowMs) / 60_000);
}

/** A free table counts as reserved from an hour before the booking until 30 minutes after. */
export function isReservedSoon(startsAt: string | null | undefined, nowMs: number): boolean {
  if (!startsAt) return false;
  const m = minutesUntil(startsAt, nowMs);
  return m <= 60 && m >= -30;
}

/** "Long stay": seated noticeably longer than this restaurant's usual dining time. */
export function isLongStay(openedAt: string, avgMinutes: number | null | undefined, nowMs: number): boolean {
  if (!avgMinutes || avgMinutes < 10) return false;
  return (nowMs - new Date(openedAt).getTime()) / 60_000 > avgMinutes * 1.25;
}

export const MOVE_LABEL: Record<TableMove['kind'], string> = {
  transfer: 'Party moved',
  merge: 'Tables merged',
  split: 'Table split off',
  order_move: 'Order moved',
};
