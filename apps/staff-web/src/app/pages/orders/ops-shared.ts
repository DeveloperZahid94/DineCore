import { HttpClient } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { API_URL, errorCode, errorMessage } from '@dinecore/web-core';

// ---------------------------------------------------------------- API shapes (jsonb builders in db/functions)
export interface OrderOption { group: string; name: string; price: string }
export interface OrderItem {
  id: string; name: string; variantName: string | null; quantity: number; unitPrice: string; lineTotal: string;
  note: string | null; status: OrderItemStatus; ticketId: string; options: OrderOption[];
  prepMinutes?: number; startedAt?: string | null; readyAt?: string | null; servedAt?: string | null;
  fireAt?: string | null; readyBy?: string | null;
}
export type OrderItemStatus = 'pending' | 'preparing' | 'ready' | 'served' | 'cancelled';

/** Dishes waiting at the pass for this order (ready, not yet served). */
export const readyItems = (o: { items: OrderItem[] }) => o.items.filter((i) => i.status === 'ready');
/**
 * Should the waiter pick this order up now? Default: as soon as any dish is ready.
 * "Together" orders: only when every dish is ready.
 */
export function isPickupReady(o: { items: OrderItem[]; serveTogether?: boolean }): boolean {
  if (!o.items.some((i) => i.status === 'ready')) return false;
  return !o.serveTogether || o.items.every((i) => i.status === 'ready' || i.status === 'served' || i.status === 'cancelled');
}
export interface OrderTicket { id: string; stationId: string | null; stationName: string | null; status: string }
export interface OrderEvent { from: string | null; to: string; actorType: string; actorName: string | null; note: string | null; at: string }
export interface OrderDoc {
  id: string; orderNumber: number; status: OrderStatus; waiterName?: string | null; note: string | null; subtotal: string; placedAt: string;
  acceptedAt: string | null; readyAt: string | null; servedAt: string | null; cancelledAt: string | null;
  cancelReason: string | null; tableLabel: string; sessionId: string; version: number; placedByStaff: boolean;
  items: OrderItem[]; tickets: OrderTicket[] | null; events: OrderEvent[] | null;
  serveTogether?: boolean; itemsTotal?: number; itemsReady?: number; itemsServed?: number; readyBy?: string | null;
}
export type OrderStatus =
  | 'awaiting_confirmation' | 'pending' | 'accepted' | 'preparing' | 'ready' | 'served' | 'completed' | 'cancelled';

export interface BillItem { description: string; quantity: number; unitPrice: string; lineTotal: string }
export interface BillPayment {
  id: string; method: string; amount: string; tendered: string; changeDue: string; status: 'completed' | 'reversed';
  /** The money account it went into (e.g. "Cash drawer", "Meezan Bank"). */
  account?: string | null;
  recordedAt: string; recordedBy: string; reversalReason: string | null;
  /** Which part of a split bill this paid (null = the bill as a whole). */
  partNo?: number | null;
}
/** One person's share of a split bill. */
export interface BillPart {
  id: string; no: number; label: string; amount: string; paid: string; remaining: string; status: 'open' | 'paid';
  items: { name: string; quantity: number; total: string }[];
}
export type SplitMode = 'equal' | 'by_guest' | 'custom';
/** One tax or charge line on a bill (snapshot taken when the bill was issued). */
export interface BillCharge { name: string; kind: 'tax' | 'charge'; rate: string; amount: string; included: boolean }
export interface BillDoc {
  id: string; billNumber: string; status: 'open' | 'paid' | 'void'; sessionId: string;
  subtotal: string; serviceCharge: string; tax: string; total: string; taxRate: string; serviceChargeRate: string;
  taxInclusive: boolean; paid: string; remaining: string; createdAt: string; paidAt: string | null;
  voidReason: string | null; version: number; tableLabel: string; branchName: string; branchAddress: string;
  branchPhone: string | null; receiptFooter: string | null; restaurantName: string; currency: string;
  locale: string; timezone: string; createdBy: string | null; items: BillItem[]; payments: BillPayment[];
  charges: BillCharge[]; taxRegistration: string | null;
  /** Split bills: allowed on this table? how it is split, and what the guests asked for. */
  splitAllowed?: boolean; splitMode?: SplitMode | null; parts?: BillPart[];
  splitPreference?: { mode: 'equal' | 'by_guest'; parts?: number } | null;
}

/** "16.000" -> "16", "7.500" -> "7.5" for display. */
export const rateLabel = (rate: string) => (rate.includes('.') ? rate.replace(/\.?0+$/, '') : rate);

// ---------------------------------------------------------------- presentation helpers
export const ORDER_STATUS: Record<OrderStatus, { label: string; badge: string }> = {
  awaiting_confirmation: { label: 'Needs confirmation', badge: 'dc-badge--warning' },
  pending: { label: 'New', badge: 'dc-badge--info' },
  accepted: { label: 'Accepted', badge: 'dc-badge--info' },
  preparing: { label: 'Preparing', badge: 'dc-badge--brand' },
  ready: { label: 'Ready', badge: 'dc-badge--success' },
  served: { label: 'Served', badge: '' },
  completed: { label: 'Completed', badge: '' },
  cancelled: { label: 'Cancelled', badge: 'dc-badge--danger' },
};

export const TICKET_STATUS: Record<string, { label: string; badge: string }> = {
  held: { label: 'Held', badge: 'dc-badge--warning' },
  new: { label: 'New', badge: 'dc-badge--info' },
  accepted: { label: 'Accepted', badge: 'dc-badge--info' },
  preparing: { label: 'Preparing', badge: 'dc-badge--brand' },
  ready: { label: 'Ready', badge: 'dc-badge--success' },
  served: { label: 'Served', badge: '' },
  cancelled: { label: 'Cancelled', badge: 'dc-badge--danger' },
};

/** "4:05" / "1:12:30" elapsed since an ISO time. */
export function elapsedLabel(fromIso: string | null | undefined, nowMs: number): string {
  if (!fromIso) return '';
  const s = Math.max(0, Math.floor((nowMs - new Date(fromIso).getTime()) / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

export function minutesSince(fromIso: string | null | undefined, nowMs: number): number {
  return fromIso ? Math.max(0, (nowMs - new Date(fromIso).getTime()) / 60000) : 0;
}

/** "5 min" style short wait label. */
export function waitLabel(fromIso: string | null | undefined, nowMs: number): string {
  const m = Math.floor(minutesSince(fromIso, nowMs));
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

export function timeIn(iso: string | null | undefined, timeZone?: string, locale = 'en'): string {
  if (!iso) return '';
  try {
    return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', timeZone }).format(new Date(iso));
  } catch {
    return new Date(iso).toLocaleTimeString();
  }
}

export function dateTimeIn(iso: string | null | undefined, timeZone?: string, locale = 'en'): string {
  if (!iso) return '';
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(new Date(iso));
  } catch {
    return new Date(iso).toLocaleString();
  }
}

const FRIENDLY: Record<string, string> = {
  outstanding_balance: 'This table still has an outstanding balance. Take payment before closing.',
  orders_in_progress: 'Some orders are still being prepared or waiting to be served.',
  unconfirmed_orders: 'Confirm or cancel the unconfirmed orders first.',
  bill_in_progress: 'Payment has started on this bill. Settle it before changing the order.',
  nothing_to_bill: 'There is nothing to bill for this table yet.',
  nothing_ready: 'Nothing is ready to serve for this order yet.',
  invalid_transition: 'That ticket has already moved on. The screen has been refreshed.',
  too_late: 'This order can no longer be cancelled.',
  has_payments: 'Reverse the payments before voiding this bill.',
  session_closed: 'This table session is already closed.',
  bill_not_open: 'This bill is no longer open.',
  version_conflict: 'Someone else changed this just now. Refreshed.',
};

/** API error -> a message a busy staff member can act on. */
export function opsError(err: unknown): string {
  const code = errorCode(err);
  return (code && FRIENDLY[code]) || errorMessage(err);
}

/** Restaurant currency & locale (cached once per app session). */
@Injectable({ providedIn: 'root' })
export class TenantFormat {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  readonly currency = signal('PKR');
  readonly locale = signal('en');
  private loaded?: Promise<void>;

  load(): Promise<void> {
    this.loaded ??= firstValueFrom(this.http.get<{ currency: string; locale: string }>(`${this.api}/api/v1/tenant`))
      .then((t) => {
        this.currency.set(t.currency?.trim() || 'PKR');
        this.locale.set(t.locale || 'en');
      })
      .catch(() => {
        this.loaded = undefined;
      });
    return this.loaded;
  }
}

/** Debounce helper for realtime bursts. */
export function debounce(fn: () => void, ms: number): () => void {
  let t: ReturnType<typeof setTimeout> | undefined;
  return () => {
    clearTimeout(t);
    t = setTimeout(fn, ms);
  };
}
