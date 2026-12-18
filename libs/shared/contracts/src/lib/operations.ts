import { z } from 'zod';
import { emailSchema, passwordSchema } from './auth';
import { allergenSchema } from './menu';
import { restaurantThemeSchema } from './themes';

const name = (max = 100) => z.string().trim().min(1).max(max);
const money = z.string().trim().regex(/^\d{1,10}(\.\d{1,2})?$/, 'Enter an amount like 1250 or 1250.50');
const version = z.number().int().positive();
const percent = z.number().min(0).max(100);

// ---------------------------------------------------------------- staff
export const ROLE_CODES = ['admin', 'branch_manager', 'kitchen_manager', 'cashier', 'waiter', 'chef', 'auditor'] as const;

/**
 * Menu pages a manager can give someone (V038). "My dashboard" is always there.
 * Pages only narrow the role: the database (core.page_allows) refuses anything the
 * role lacks, and anything a page not chosen would need. Keep in step with it.
 */
export const STAFF_PAGES = [
  { code: 'dashboard', label: 'Dashboard', path: '/dashboard' },
  { code: 'orders', label: 'Orders', path: '/orders' },
  { code: 'kitchen', label: 'Kitchen', path: '/kitchen' },
  { code: 'floor', label: 'Floor', path: '/waiter' },
  { code: 'cashier', label: 'Cashier', path: '/cashier' },
  { code: 'bills', label: 'Bills', path: '/bills' },
  { code: 'expenses', label: 'Expenses', path: '/expenses' },
  { code: 'menu', label: 'Menu', path: '/menu' },
  { code: 'tables', label: 'Tables & QR', path: '/tables' },
  { code: 'staff', label: 'Staff', path: '/staff' },
  { code: 'payroll', label: 'Payroll', path: '/payroll' },
  { code: 'settings', label: 'Settings', path: '/settings' },
  { code: 'reports', label: 'Reports', path: '/reports' },
  { code: 'audit', label: 'Audit log', path: '/audit' },
] as const;
export type StaffPage = (typeof STAFF_PAGES)[number]['code'];
const PAGE_CODES = STAFF_PAGES.map((p) => p.code) as [StaffPage, ...StaffPage[]];
/** null = everything the role allows (people added before pages existed). */
export const staffPagesSchema = z.array(z.enum(PAGE_CODES)).max(STAFF_PAGES.length).nullable();

/** The shift someone normally works; times are suggestions the manager can change. */
export const SHIFTS = [
  { code: 'morning', label: 'Morning', starts: '07:00', ends: '15:00' },
  { code: 'afternoon', label: 'Afternoon', starts: '12:00', ends: '20:00' },
  { code: 'evening', label: 'Evening', starts: '16:00', ends: '00:00' },
  { code: 'night', label: 'Night', starts: '20:00', ends: '04:00' },
  { code: 'day', label: 'Day', starts: '09:00', ends: '21:00' },
  { code: 'day_night', label: 'Day & night', starts: '09:00', ends: '03:00' },
  { code: 'custom', label: 'Custom', starts: '10:00', ends: '18:00' },
] as const;
export type ShiftCode = (typeof SHIFTS)[number]['code'];
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a time like 09:00');
export const staffShiftSchema = z.object({
  code: z.enum(SHIFTS.map((x) => x.code) as [ShiftCode, ...ShiftCode[]]),
  starts: clock,
  ends: clock,
}).refine((x) => x.starts !== x.ends, { message: 'The shift must end at a different time', path: ['ends'] });
export type StaffShift = z.infer<typeof staffShiftSchema>;
/** "Night · 20:00–04:00" */
export const shiftLabel = (s: StaffShift | null | undefined): string =>
  s ? `${SHIFTS.find((x) => x.code === s.code)?.label ?? s.code} · ${s.starts}–${s.ends}` : '';
export const staffInviteSchema = z.object({
  email: emailSchema,
  fullName: name(120),
  role: z.enum(ROLE_CODES),
  branchIds: z.array(z.uuid()).max(100).default([]),
  /** Tables they serve at once; null = role default (waiters 4, others none). */
  maxTables: z.number().int().min(0).max(50).nullish(),
  /** invite: they choose a password from an emailed link. password: active now on a temporary password. */
  access: z.enum(['invite', 'password']).default('invite'),
  /** With access 'password': also email the temporary password to them. */
  sendEmail: z.boolean().default(false),
  /** Pages they can open besides "My dashboard"; omitted = all the role allows. The form starts with none ticked. */
  pages: staffPagesSchema.default(null),
  shift: staffShiftSchema.nullish(),
});
export type StaffInvite = z.infer<typeof staffInviteSchema>;

/** Shown once after a temporary password is set; the person must change it at sign-in. */
export interface TemporaryCredentials {
  email: string;
  tempPassword: string;
  expiresAt: string;
  loginUrl: string;
}

export const staffUpdateSchema = z.object({
  version,
  fullName: name(120),
  phone: z.string().trim().max(30).nullish(),
  role: z.enum(ROLE_CODES),
  branchIds: z.array(z.uuid()).max(100).default([]),
  status: z.enum(['active', 'disabled']),
  /** Omit to keep; null = role default. */
  maxTables: z.number().int().min(0).max(50).nullish(),
  /** Pages and shift are saved together: send both, or neither to keep them. */
  pages: staffPagesSchema.optional(),
  shift: staffShiftSchema.nullable().optional(),
}).refine((x) => (x.pages === undefined) === (x.shift === undefined), { message: 'Send pages and shift together', path: ['pages'] });
export type StaffUpdate = z.infer<typeof staffUpdateSchema>;

export const acceptInviteSchema = z.object({ token: z.string().min(20).max(200), password: passwordSchema });

// ---------------------------------------------------------------- tenant & branch settings
export const tenantUpdateSchema = z.object({
  version,
  name: name(120),
  currency: z.string().regex(/^[A-Z]{3}$/),
  locale: z.string().min(2).max(20),
  logoUrl: z.string().max(500).nullish(),
  tagline: z.string().trim().max(120).nullish(),
  // The look (theme, accent colour) is the platform's to choose: tenantThemeSchema.
});

const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Use a colour like #ff7a2f');
/** A restaurant's look, set by the platform admin: a theme and, optionally, its own accent colour. */
export const tenantThemeSchema = z.object({
  theme: restaurantThemeSchema,
  brandColor: hexColor.nullable().default(null),
});

export const branchSettingsSchema = z.object({
  version,
  /** Legacy: taxes are restaurant-wide now (taxSettingsSchema). Omit to keep the stored values. */
  taxRate: percent.nullish(),
  serviceChargeRate: percent.nullish(),
  taxInclusive: z.boolean().nullish(),
  requireOrderConfirmation: z.boolean(),
  receiptFooter: z.string().trim().max(300).nullish(),
});

// ---------------------------------------------------------------- taxes & charges
/** One line on every bill: a tax (GST, VAT, PST…) or a charge (service, packaging…). */
export const taxRuleSchema = z.object({
  name: z.string().trim().min(1, 'Give it a name').max(40),
  kind: z.enum(['tax', 'charge']),
  rate: z
    .string()
    .trim()
    .regex(/^\d{1,3}(\.\d{1,3})?$/, 'Enter a rate like 16 or 7.5')
    .refine((v) => Number(v) <= 100, 'At most 100%'),
  /** Taxes only: also charge this tax on the charges (e.g. GST on the service charge). */
  appliesToCharges: z.boolean().default(false),
  isActive: z.boolean().default(true),
});
export type TaxRule = z.infer<typeof taxRuleSchema>;

/** Restaurant-wide: applied to every bill in every branch. */
export const taxSettingsSchema = z
  .object({
    version,
    /** Menu prices already include the taxes (taxes are shown as "incl." instead of added). */
    pricesIncludeTax: z.boolean(),
    registrationLabel: z.string().trim().max(30).nullish(),
    registrationNumber: z.string().trim().max(50).nullish(),
    rules: z.array(taxRuleSchema).max(12, 'Add at most 12 lines'),
  })
  .refine((v) => new Set(v.rules.map((r) => r.name.toLowerCase())).size === v.rules.length, {
    message: 'Each tax or charge needs a different name',
    path: ['rules'],
  });
export type TaxSettingsInput = z.infer<typeof taxSettingsSchema>;

// ---------------------------------------------------------------- venue
export const areaSchema = z.object({ name: name(60), sortOrder: z.number().int().default(0) });
export const areaUpdateSchema = areaSchema.extend({ version });

export const tableCreateSchema = z.object({
  areaId: z.uuid(),
  label: name(20),
  seats: z.number().int().min(1).max(50).default(4),
  /** Guests at this table may split the bill (and the cashier can split it). */
  splitBill: z.boolean().default(false),
  /** Guests at this table may play small games while they wait. */
  games: z.boolean().default(false),
  /** Guests at this table may pay online by scanning the restaurant's payment QR (a cashier confirms it). */
  onlinePay: z.boolean().default(false),
});
export const tableUpdateSchema = tableCreateSchema.extend({
  version, isActive: z.boolean(), splitBill: z.boolean().optional(), games: z.boolean().optional(), onlinePay: z.boolean().optional(),
});
export const tablesGamesSchema = z.object({ allowed: z.boolean() });
export const tablesOnlinePaySchema = z.object({ allowed: z.boolean() });

// ---------------------------------------------------------------- online payment (scan to pay)
/** A way guests may pay online: what they see, where to pay, and the account the money lands in. */
export const payOptionSchema = z.object({
  version: version.optional(),
  label: z.string().trim().min(1, 'Name it, e.g. Google Pay or JazzCash').max(40),
  accountId: z.uuid('Choose the account the money goes into'),
  branchId: z.uuid().nullish(),
  accountTitle: z.string().trim().max(80).nullish(),
  accountNumber: z.string().trim().max(60).nullish(),
  qrUrl: z.string().max(500).nullish(),
  instructions: z.string().trim().max(300).nullish(),
  sortOrder: z.number().int().min(0).max(999).optional(),
  isActive: z.boolean().optional(),
});
export type PayOptionInput = z.infer<typeof payOptionSchema>;
/** "I've paid": the amount is worked out by the server. partId: one share of a split bill. */
export const guestPayClaimSchema = z.object({
  optionId: z.uuid(),
  partId: z.uuid().nullish(),
  reference: z.string().trim().max(60).nullish(),
});
export const payClaimRejectSchema = z.object({ reason: z.string().trim().min(3, 'Tell the guest why').max(200) });
export const PAY_CLAIM_STATUSES = ['pending', 'confirmed', 'rejected', 'withdrawn'] as const;
export type PayClaimStatus = (typeof PAY_CLAIM_STATUSES)[number];

/** Floor plan: positions are percent of the area's canvas. */
export const TABLE_SHAPES = ['square', 'round', 'rect'] as const;
export type TableShape = (typeof TABLE_SHAPES)[number];
export const floorLayoutSchema = z.object({
  items: z
    .array(z.object({ id: z.uuid(), version, x: z.number().min(0).max(100), y: z.number().min(0).max(100), shape: z.enum(TABLE_SHAPES) }))
    .min(1)
    .max(500),
});

export const stationSchema = z.object({
  name: name(40),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).default('#ff8a3d'),
  sortOrder: z.number().int().default(0),
});
export const stationUpdateSchema = stationSchema.extend({ version });

// ---------------------------------------------------------------- menu
export const DIETARY_TAGS = ['veg', 'vegan', 'egg', 'non_veg', 'spicy', 'gluten_free', 'contains_nuts', 'chef_pick', 'new'] as const;

export const categorySchema = z.object({
  name: name(60),
  icon: z.string().max(8).nullish(),
  sortOrder: z.number().int().default(0),
});
export const categoryUpdateSchema = categorySchema.extend({ version, isActive: z.boolean() });

const mediaUrl = z
  .string()
  .max(500)
  .regex(/^(https:\/\/[^\s<>"]+|\/media\/[A-Za-z0-9/_.-]+)$/, 'Use an uploaded file or an https:// link')
  .nullish();

export const menuItemSchema = z.object({
  categoryId: z.uuid(),
  stationId: z.uuid().nullish(),
  name: name(100),
  description: z.string().trim().max(600).default(''),
  imageUrl: mediaUrl,
  modelUrl: mediaUrl,
  basePrice: money,
  tags: z
    .array(z.enum(DIETARY_TAGS))
    .max(9)
    .default([])
    .refine((t) => !(t.includes('non_veg') && (t.includes('veg') || t.includes('vegan'))), 'A dish cannot be both vegetarian and non-vegetarian'),
  allergens: z.array(allergenSchema).max(14).default([]),
  prepMinutes: z.number().int().min(0).max(240).nullish(),
  calories: z.number().int().min(0).max(10000).nullish(),
  isAvailable: z.boolean().default(true),
  sortOrder: z.number().int().default(0),
  variants: z
    .array(z.object({ id: z.uuid().optional(), name: name(40), price: money, sortOrder: z.number().int().default(0) }))
    .max(12)
    .default([]),
  addOnGroups: z
    .array(
      z.object({
        id: z.uuid().optional(),
        name: name(60),
        minSelect: z.number().int().min(0).max(20).default(0),
        maxSelect: z.number().int().min(1).max(20).default(1),
        sortOrder: z.number().int().default(0),
        options: z
          .array(
            z.object({
              id: z.uuid().optional(),
              name: name(60),
              price: money.default('0'),
              isAvailable: z.boolean().default(true),
              sortOrder: z.number().int().default(0),
            }),
          )
          .max(30)
          .default([]),
      }),
    )
    .max(10)
    .default([]),
});
export type MenuItemInput = z.infer<typeof menuItemSchema>;
export const menuItemUpdateSchema = menuItemSchema.extend({ version });

export const availabilitySchema = z.object({ branchId: z.uuid().nullish(), available: z.boolean() });

export const aiDescribeSchema = z.object({
  name: name(100),
  category: z.string().max(60).optional(),
  notes: z.string().max(400).optional(),
  cuisine: z.string().max(60).optional(),
});

// ---------------------------------------------------------------- orders, kitchen, service
export const orderLineSchema = z.object({
  menuItemId: z.uuid(),
  variantId: z.uuid().nullish(),
  optionIds: z.array(z.uuid()).max(30).default([]),
  quantity: z.number().int().min(1).max(50),
  note: z.string().trim().max(200).nullish(),
});
export const placeOrderSchema = z.object({
  items: z.array(orderLineSchema).min(1).max(30),
  note: z.string().trim().max(300).nullish(),
  /** Bring every dish at once: the kitchen staggers start times. Default: each dish as soon as it is ready. */
  serveTogether: z.boolean().default(false),
});
export type PlaceOrder = z.infer<typeof placeOrderSchema>;

export const reasonSchema = z.object({ reason: z.string().trim().min(3).max(300) });
export const ticketStatusSchema = z.object({ status: z.enum(['accepted', 'preparing', 'ready', 'served']) });
export const itemReadySchema = z.object({ ready: z.boolean() });
/** Kitchen moves one dish (and back, to undo a tap). */
export const itemStatusSchema = z.object({ status: z.enum(['pending', 'preparing', 'ready']) });
/** Waiter serves a set of ready dishes. */
export const serveItemsSchema = z.object({ itemIds: z.array(z.uuid()).min(1).max(100) });
export const requestStatusSchema = z.object({ status: z.enum(['acknowledged', 'resolved']) });

// ---------------------------------------------------------------- table management
const moveReason = z.string().trim().max(200).nullish();
/** Move the whole party to a free table. */
export const tableTransferSchema = z.object({ toTableId: z.uuid(), reason: moveReason });
/** Join another table to this session (one bill). */
export const tableMergeSchema = z.object({ tableId: z.uuid(), reason: moveReason });
export const tableUnmergeSchema = z.object({ reason: moveReason });
/** Move one order to another table. */
export const orderMoveSchema = z.object({ toTableId: z.uuid(), reason: moveReason });
export const dayQuerySchema = z.object({ day: z.iso.date().optional() });

export const reservationSchema = z.object({
  guestName: z.string().trim().min(1).max(80),
  guestPhone: z.string().trim().max(30).regex(/^[0-9+()\-\s]*$/, 'Digits, spaces and + ( ) - only').nullish(),
  partySize: z.number().int().min(1).max(50),
  startsAt: z.iso.datetime({ offset: true }),
  durationMinutes: z.number().int().min(15).max(480).default(90),
  tableId: z.uuid().nullish(),
  note: z.string().trim().max(200).nullish(),
  /** The guest agreed to booking messages on WhatsApp, at this number (E.164, from toE164). */
  whatsappConsent: z.boolean().default(false),
  whatsappPhone: z.string().regex(/^\+[1-9]\d{7,14}$/, 'Use the international format, e.g. +923001234567').nullish(),
});
export type ReservationInput = z.infer<typeof reservationSchema>;
export const reservationUpdateSchema = reservationSchema.extend({ version });
export const reservationStatusSchema = z.object({ version, status: z.enum(['booked', 'cancelled', 'no_show']) });
export const reservationSeatSchema = z.object({ tableId: z.uuid().nullish() });

// ---------------------------------------------------------------- WhatsApp notifications
/** E.164, as produced by toE164() from @dinecore/domain. */
export const e164Schema = z.string().regex(/^\+[1-9]\d{7,14}$/, 'Enter the number with its country code');
export const WHATSAPP_PROVIDERS = ['meta', 'twilio', 'dev'] as const;
export const WHATSAPP_KINDS = ['order_confirmed', 'order_ready', 'order_cancelled', 'receipt', 'reservation_confirmed', 'reservation_cancelled'] as const;
export type WhatsAppKind = (typeof WHATSAPP_KINDS)[number];
const templateId = z.string().trim().max(80).regex(/^[A-Za-z0-9_.-]*$/, 'Letters, digits, _ . - only');
export const whatsappSettingsSchema = z.object({
  version: z.number().int().min(0),
  provider: z.enum(WHATSAPP_PROVIDERS),
  enabled: z.boolean(),
  /** Meta: phone number ID. Twilio: the WhatsApp sender number (+E.164). */
  senderId: z.string().trim().max(64).regex(/^[0-9A-Za-z+:_-]*$/).nullish(),
  /** Twilio Account SID. */
  accountId: z.string().trim().max(64).regex(/^[0-9A-Za-z_-]*$/).nullish(),
  /** Write-only: Meta access token / Twilio auth token. Omit to keep the stored one. */
  secret: z.string().trim().min(8).max(1000).optional(),
  defaultCountryCode: z.string().regex(/^[1-9]\d{0,3}$/, 'Digits only, e.g. 92'),
  templateLanguage: z.string().regex(/^[a-z]{2}(_[A-Z]{2})?$/, 'e.g. en or en_US'),
  sendOrderUpdates: z.boolean(),
  sendReceipts: z.boolean(),
  sendReservations: z.boolean(),
  templates: z.partialRecord(z.enum(WHATSAPP_KINDS), templateId).default({}),
});
export type WhatsAppSettingsInput = z.infer<typeof whatsappSettingsSchema>;
export const whatsappTestSchema = z.object({ phone: e164Schema });
/** Guest opt-in: the box must be ticked; the wording shown is stored as evidence. */
export const guestWhatsappSchema = z.object({
  phone: e164Schema,
  consent: z.literal(true),
  wording: z.string().trim().min(20).max(400),
});
export const whatsappStopSchema = z.object({ token: z.string().regex(/^[0-9a-f]{64}$/) });

// ---------------------------------------------------------------- kitchen voice
export const VOICE_PLACEHOLDERS = ['order', 'table', 'items', 'count', 'station'] as const;
export const kitchenVoiceSchema = z.object({
  version: z.number().int().min(0),
  enabled: z.boolean(),
  /** Spoken for each new order, e.g. "New order {order} for table {table}. {items}." */
  template: z.string().trim().min(1).max(200)
    .refine((t) => !/[{}<>]/.test(t.replace(/\{(order|table|items|count|station)\}/g, '')), 'Only {order} {table} {items} {count} {station} can be used'),
  lang: z.string().regex(/^[a-z]{2,3}(-[A-Z]{2})?$/),
  rate: z.number().min(0.5).max(1.5),
});
export type KitchenVoice = z.infer<typeof kitchenVoiceSchema>;
const guestLine = z.string().trim().min(1).max(200)
  .refine((t) => !/[{}<>]/.test(t.replace(/\{(order|table|minutes|restaurant)\}/g, '')), 'Only {order} {table} {minutes} {restaurant} can be used');
/** What the guest's phone says: when the order is placed, and when it is on its way. */
export const guestVoiceSchema = z.object({
  version: z.number().int().min(0),
  enabled: z.boolean(),
  placed: guestLine,
  ready: guestLine,
  lang: z.string().regex(/^[a-z]{2,3}(-[A-Z]{2})?$/),
});

// ---------------------------------------------------------------- guest reviews
export const REVIEW_TAGS = {
  good: ['tasty_food', 'friendly_staff', 'fast_service', 'great_value', 'nice_ambience', 'clean'],
  bad: ['slow_service', 'cold_food', 'wrong_order', 'too_pricey', 'noisy', 'small_portions'],
} as const;
export type ReviewTag = (typeof REVIEW_TAGS)['good'][number] | (typeof REVIEW_TAGS)['bad'][number];
export const REVIEW_TAG_LABEL: Record<ReviewTag, string> = {
  tasty_food: 'Tasty food', friendly_staff: 'Friendly staff', fast_service: 'Fast service', great_value: 'Great value',
  nice_ambience: 'Nice ambience', clean: 'Clean', slow_service: 'Slow service', cold_food: 'Food was cold',
  wrong_order: 'Wrong order', too_pricey: 'Too pricey', noisy: 'Too noisy', small_portions: 'Small portions',
};
const stars = z.number().int().min(1).max(5);
export const guestReviewSchema = z.object({
  rating: stars,
  food: stars.nullish(),
  service: stars.nullish(),
  tags: z.array(z.enum([...REVIEW_TAGS.good, ...REVIEW_TAGS.bad])).max(8).default([]),
  comment: z.string().trim().max(500).nullish(),
});

// ---------------------------------------------------------------- billing
/** accountId: where the money went (cash drawer, bank, card machine, wallet); omitted = the branch's cash drawer.
 *  tendered matters only for cash (change is worked out from it). */
export const paymentSchema = z.object({ amount: money, tendered: money.optional(), accountId: z.uuid().optional() });

// ---------------------------------------------------------------- paged lists
const pageParams = {
  limit: z.coerce.number().int().min(1).max(200).default(25),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
};
export const ordersPageQuerySchema = z.object({
  scope: z.enum(['active', 'today', 'all']).default('all'),
  q: z.string().trim().max(40).optional(),
  status: z.enum(['waiting', 'kitchen', 'ready', 'served', 'cancelled']).optional(),
  ...pageParams,
});
export const auditPageQuerySchema = z.object({
  q: z.string().trim().max(60).optional(),
  /** Action codes whose on-screen name matched the search (comma-separated). */
  actions: z.string().max(1500).regex(/^[a-z0-9_.,]*$/).optional(),
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  ...pageParams,
});
export const whatsappLogQuerySchema = z.object({
  status: z.enum(['queued', 'sending', 'sent', 'failed', 'skipped']).optional(),
  ...pageParams,
});

// ---------------------------------------------------------------- bill history
export const billsQuerySchema = z.object({
  branchId: z.uuid().optional(),
  from: z.iso.date(),
  to: z.iso.date(),
  status: z.enum(['open', 'paid', 'void']).optional(),
  q: z.string().trim().max(60).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});

// ---------------------------------------------------------------- reports
export const reportRangeSchema = z.object({
  branchId: z.uuid().optional(),
  from: z.iso.date(),
  to: z.iso.date(),
});

// ---------------------------------------------------------------- public (guest)
/** A phone's position from the browser (metres of accuracy). Used once; never stored. */
export const guestPositionSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  accuracy: z.number().min(0).max(100_000),
});
export type GuestPosition = z.infer<typeof guestPositionSchema>;
export const joinSessionSchema = z.object({
  qrToken: z.string().regex(/^[A-Za-z0-9_-]{32,64}$/),
  /** Sent when the branch checks that guests are at the restaurant (null: could not get one). */
  position: guestPositionSchema.nullish(),
});

/** Ordering only at the restaurant (per branch). */
export const ORDER_LOCATION_MODES = ['off', 'confirm', 'strict'] as const;
export type OrderLocationMode = (typeof ORDER_LOCATION_MODES)[number];
export const branchLocationSchema = z.object({
  version,
  mode: z.enum(ORDER_LOCATION_MODES),
  lat: z.number().min(-90).max(90).nullable(),
  lng: z.number().min(-180).max(180).nullable(),
  radiusM: z.number().int().min(30).max(2000),
});
export type BranchLocation = z.infer<typeof branchLocationSchema>;
export const guestRequestSchema = z.object({
  kind: z.enum(['waiter', 'bill', 'water', 'cutlery']),
  note: z.string().trim().max(200).nullish(),
});
/** Ask for the bill, optionally split (only on tables that allow it). */
export const guestBillRequestSchema = z.object({
  split: z.discriminatedUnion('mode', [
    z.object({ mode: z.literal('equal'), parts: z.number().int().min(2).max(20) }),
    z.object({ mode: z.literal('by_guest') }),
  ]).nullish(),
});
export const billSplitSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('none') }),
  z.object({ mode: z.literal('equal'), parts: z.number().int().min(2).max(20) }),
  z.object({ mode: z.literal('by_guest') }),
  z.object({ mode: z.literal('custom'), amounts: z.array(money).min(2).max(20) }),
]);
/** Paying one person's share. Amount omitted = everything that part still owes. */
export const partPaymentSchema = z.object({ amount: money.optional(), tendered: money.optional(), accountId: z.uuid().optional() });
export const conciergeSchema = z.object({ question: z.string().trim().min(2).max(300) });

// ---------------------------------------------------------------- platform
export const platformLoginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1).max(128),
});
/** Longer than for staff: this account reaches every restaurant. */
export const platformChangePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: z.string().min(12, 'Use at least 12 characters').max(128, 'Use at most 128 characters'),
});
const sqlStatement = { sql: z.string().trim().min(1).max(20_000), tenantId: z.uuid().nullable() };
export const sqlRunSchema = z.object(sqlStatement);
/** Writes need the number of rows shown in the preview and the admin's password again. */
export const sqlExecuteSchema = z.object({ ...sqlStatement, expectedRows: z.number().int().min(1).max(5000), password: z.string().min(1).max(128) });
export const passwordConfirmSchema = z.object({ password: z.string().min(1).max(128) });
/** Deleting a restaurant: its name typed again, and the admin's password. */
export const tenantDeleteStartSchema = z.object({ confirmName: z.string().trim().min(1).max(120), password: z.string().min(1).max(128) });
/** The SHA-256 of the backup file as the browser received it. */
export const tenantDeleteFinishSchema = z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/) });
export const backupSettingsSchema = z.object({
  enabled: z.boolean(),
  everyHours: z.number().int().min(6).max(720),
  keep: z.number().int().min(1).max(30),
});
/** `hash` is the list of changes the admin saw: nothing else is applied. */
export const migrationsApplySchema = z.object({ hash: z.string().length(64), backup: z.boolean(), password: z.string().min(1).max(128) });
export const migrationFileQuery = z.object({ path: z.string().min(1).max(200) });
/** A message to one restaurant or to all. With `stopsAt` the service stops then; stopping needs the password. */
export const noticeCreateSchema = z.object({
  tenantId: z.uuid().nullable(),
  tone: z.enum(['info', 'warning', 'danger']),
  message: z.string().trim().min(3, 'Write a message').max(300),
  guestMessage: z.string().trim().max(300).refine((v) => !v || v.length >= 3, 'Too short').nullish(),
  startsAt: z.iso.datetime({ offset: true }).nullish(),
  stopsAt: z.iso.datetime({ offset: true }).nullish(),
  endsAt: z.iso.datetime({ offset: true }).nullish(),
  untilPaid: z.boolean().default(false),
  password: z.string().max(128).optional(),
}).refine((v) => !v.untilPaid || v.tenantId, { message: 'Choose one restaurant', path: ['tenantId'] });

/** What the staff and guest apps show. Guests get their own text, never the one for staff. */
export interface ServiceNotice { id: string; tone: 'info' | 'warning' | 'danger'; message: string; stopsAt: string | null; endsAt: string | null }
export interface ServiceStatus { stopped: { message: string; until: string | null; everyone: boolean } | null; notices: ServiceNotice[] }

export const tenantStatusSchema = z.object({ status: z.enum(['active', 'suspended', 'closed']), reason: z.string().trim().min(3).max(300) });
const planCode = z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9_-]{1,29}$/, 'Use 2–30 lowercase letters, numbers, - or _');
const reason = z.string().trim().min(3, 'Give a short reason').max(300);
const billingCycle = z.enum(['monthly', 'yearly']);
const optionalEmail = z.union([emailSchema, z.literal('')]).nullish();

/** A membership plan, created or edited by the platform admin. */
export const planSaveSchema = z.object({
  name: z.string().trim().min(2).max(60),
  description: z.string().trim().max(300).default(''),
  priceMonthly: money,
  priceYearly: money,
  currency: z.string().regex(/^[A-Z]{3}$/, 'Use a 3-letter currency code'),
  trialDays: z.number().int().min(0).max(365).default(0),
  maxBranches: z.number().int().min(1).max(10000),
  maxTables: z.number().int().min(1).max(100000),
  maxStaff: z.number().int().min(1).max(100000),
  features: z.array(z.string().trim().min(1).max(80)).max(20).default([]),
  sortOrder: z.number().int().min(0).max(1000).default(0),
  isActive: z.boolean().default(true),
});
export const planCodeParam = planCode;

/** Modules (optional parts of DineCore) a plan includes. Core modules are always on and cannot be listed. */
const moduleCode = z.string().regex(/^[a-z][a-z0-9_]{1,29}$/, 'Unknown module');
export const planModulesSchema = z.object({ modules: z.array(moduleCode).max(50) });
/** Per-restaurant overrides: true = on even if the plan leaves it out, false = off even if the plan has it. */
export const tenantModulesSchema = z.object({ overrides: z.record(moduleCode, z.boolean()) });
export type PlanSave = z.infer<typeof planSaveSchema>;

/** Platform admin onboards a restaurant; the owner gets a temporary password. */
export const tenantCreateSchema = z.object({
  restaurantName: z.string().trim().min(2).max(120),
  slug: z.string().trim().toLowerCase().regex(/^[a-z0-9](?:[a-z0-9-]{1,48}[a-z0-9])$/, 'Use 3–50 lowercase letters, numbers or hyphens'),
  currency: z.string().regex(/^[A-Z]{3}$/, 'Use a 3-letter currency code'),
  timezone: z.string().min(1).max(64),
  branchName: z.string().trim().min(2).max(120),
  ownerName: z.string().trim().min(1).max(120),
  ownerEmail: emailSchema,
  planCode,
  billingCycle: billingCycle.default('monthly'),
  billingEmail: optionalEmail,
  sendEmail: z.boolean().default(true),
  /** Its look from the start (changeable later on its page). */
  theme: restaurantThemeSchema.default('ember'),
  brandColor: hexColor.nullish(),
});
export type TenantCreate = z.infer<typeof tenantCreateSchema>;

export const subscriptionUpdateSchema = z.object({
  planCode,
  billingCycle,
  billingEmail: optionalEmail,
  /** Paid-through date. Omit to keep the current one. */
  paidThrough: z.iso.date().nullish(),
});
export const membershipCancelSchema = z.object({ mode: z.enum(['period_end', 'immediate']), reason });
export const membershipResumeSchema = z.object({ reason });
export const userPasswordResetSchema = z.object({ sendEmail: z.boolean().default(true) });

export const invoiceGenerateSchema = z.object({
  dueDays: z.number().int().min(0).max(90).default(7),
  notes: z.string().trim().max(500).nullish(),
  sendEmail: z.boolean().default(true),
});
export const invoicesGenerateDueSchema = z.object({
  daysAhead: z.number().int().min(0).max(60).default(7),
  dueDays: z.number().int().min(0).max(90).default(7),
  sendEmail: z.boolean().default(true),
});
export const invoicePaymentSchema = z.object({
  method: z.enum(['bank_transfer', 'card', 'cash', 'cheque', 'online', 'other']),
  reference: z.string().trim().max(120).nullish(),
  paidAt: z.iso.date().nullish(),
  notes: z.string().trim().max(500).nullish(),
});
export const invoiceVoidSchema = z.object({ reason });
export const invoiceFilterSchema = z.enum(['open', 'overdue', 'due_soon', 'paid', 'void']);

/** Email provider per restaurant. Secrets are write-only: the API never returns them. */
export const emailProviderSchema = z.enum(['brevo', 'sendgrid', 'smtp']);
export const emailSettingsSchema = z
  .object({
    provider: emailProviderSchema,
    fromEmail: emailSchema,
    fromName: z.string().trim().min(1).max(120),
    replyTo: optionalEmail,
    /** API key (Brevo / SendGrid) or SMTP password. Omit to keep the stored one. */
    secret: z.string().trim().min(6).max(500).nullish(),
    smtpHost: z.string().trim().regex(/^[A-Za-z0-9.-]{1,253}$/, 'Enter a host name like smtp.gmail.com').nullish(),
    smtpPort: z.number().int().min(1).max(65535).nullish(),
    smtpSecure: z.boolean().default(false),
    smtpUser: z.string().trim().max(254).nullish(),
    isEnabled: z.boolean().default(true),
  })
  .refine((v) => v.provider !== 'smtp' || (!!v.smtpHost && !!v.smtpPort), {
    message: 'SMTP needs a host and port',
    path: ['smtpHost'],
  });
export type EmailSettingsInput = z.infer<typeof emailSettingsSchema>;
export const emailTestSchema = z.object({ to: emailSchema });

// ---------------------------------------------------------------- expenses
const optionalMoney = z.union([money, z.literal('')]).optional();
const isoDay = z.iso.date();
export const expenseMethodSchema = z.enum(['cash', 'bank', 'card', 'wallet']);
const expenseFields = {
  date: isoDay.optional(),
  category: z.string().trim().min(1, 'Choose a category').max(60),
  supplierId: z.uuid().nullish(),
  description: z.string().trim().max(300).nullish(),
  reference: z.string().trim().max(60).nullish(),
  amount: money,
  dueDate: z.union([isoDay, z.literal('')]).nullish(),
};
/** A new expense, paid in full, partly or not at all (credit). */
export const expenseCreateSchema = z.object({
  ...expenseFields,
  paidNow: optionalMoney,
  method: expenseMethodSchema.default('cash'),
  /** The account the money left; omitted = the branch's account of `method`. */
  accountId: z.uuid().optional(),
  fromAdvance: optionalMoney,
});
export const expenseUpdateSchema = z.object({ ...expenseFields, version: z.number().int().min(1) });
export const expensePaySchema = z.object({
  amount: money,
  /** 'advance' = from the supplier's advance (no account). Otherwise give accountId (or, older apps, a method). */
  method: z.enum(['cash', 'bank', 'card', 'wallet', 'advance']).optional(),
  accountId: z.uuid().optional(),
  paidOn: isoDay.optional(),
  note: z.string().trim().max(200).nullish(),
}).refine((b) => b.method || b.accountId, { message: 'Choose the account it was paid from', path: ['accountId'] });
export const supplierAdvanceSchema = z.object({
  supplierId: z.uuid(),
  amount: money,
  method: expenseMethodSchema.optional(),
  accountId: z.uuid().optional(),
  paidOn: isoDay.optional(),
  note: z.string().trim().max(200).nullish(),
}).refine((b) => b.method || b.accountId, { message: 'Choose the account it was paid from', path: ['accountId'] });
export const supplierSaveSchema = z.object({
  name: z.string().trim().min(1, 'Enter the supplier name').max(120),
  phone: z.string().trim().max(30).nullish(),
  note: z.string().trim().max(300).nullish(),
  version: z.number().int().min(1).optional(),
});
export const expensesQuerySchema = z.object({
  branchId: z.uuid().optional(),
  from: isoDay,
  to: isoDay,
  status: z.enum(['unpaid', 'partial', 'paid', 'void', 'owed']).optional(),
  q: z.string().trim().max(60).optional(),
  categoryId: z.uuid().optional(),
  supplierId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(25),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});
export type ExpenseCreate = z.infer<typeof expenseCreateSchema>;

// ---------------------------------------------------------------- service staff
export const shiftEndSchema = z.object({ note: z.string().trim().max(200).nullish() });
export const shiftForSchema = z.object({ userId: z.uuid() });
export const sessionAssignSchema = z.object({ waiterId: z.uuid().nullable() });
export const assignmentModeSchema = z.object({
  mode: z.enum(['auto', 'manual']),
  escalateSeconds: z.number().int().min(15).max(900).default(90),
});

// ---------------------------------------------------------------- payroll
/** A month as "YYYY-MM". */
export const payPeriodSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use a month like 2026-12');
/** Payroll home page: the year to show ("2026"). */
export const payYearQuerySchema = z.object({ year: z.coerce.number().int().min(2000).max(2100) });
const optionalNumberText = z.union([z.string().trim().regex(/^\d{1,5}(\.\d{1,2})?$/), z.literal('')]).nullish();
export const paySettingsSchema = z.object({
  branchId: z.uuid(),
  payType: z.enum(['monthly', 'hourly', 'daily']),
  rate: money,
  overtimeAfter: optionalNumberText,
  overtimeRate: z.union([money, z.literal('')]).nullish(),
  commissionPct: optionalNumberText,
  fiveStarBonus: z.union([money, z.literal('')]).nullish(),
  /** Paid leave days earned over a year (built up evenly). */
  paidLeavePerYear: optionalNumberText,
  version: z.number().int().min(1).nullish(),
});
export const payAdjustmentSchema = z.object({
  userId: z.uuid(),
  period: payPeriodSchema,
  kind: z.enum(['bonus', 'deduction', 'advance']),
  amount: money,
  note: z.string().trim().max(200).nullish(),
  method: z.enum(['cash', 'bank', 'card', 'wallet']).nullish(),
  /** Advances only: the account the money left. */
  accountId: z.uuid().optional(),
});
export const payrollPaySchema = z.object({
  version: z.number().int().min(1),
  method: z.enum(['cash', 'bank', 'card', 'wallet']).optional(),
  accountId: z.uuid().optional(),
  paidOn: z.iso.date().optional(),
}).refine((b) => b.method || b.accountId, { message: 'Choose the account salaries were paid from', path: ['accountId'] });

// ---------------------------------------------------------------- leave
export const leaveKindSchema = z.enum(['paid', 'unpaid', 'sick']);
export const leaveRequestSchema = z.object({
  branchId: z.uuid(),
  kind: leaveKindSchema,
  from: z.iso.date(),
  to: z.iso.date(),
  note: z.string().trim().max(200).nullish(),
}).refine((v) => v.to >= v.from, { message: 'The last day must be on or after the first day', path: ['to'] });
export const leaveAddSchema = z.object({
  userId: z.uuid(),
  branchId: z.uuid(),
  kind: leaveKindSchema,
  from: z.iso.date(),
  to: z.iso.date(),
  note: z.string().trim().max(200).nullish(),
}).refine((v) => v.to >= v.from, { message: 'The last day must be on or after the first day', path: ['to'] });
export const leaveDecideSchema = z.object({
  version: z.number().int().min(1),
  approve: z.boolean(),
  note: z.string().trim().max(200).nullish(),
});

// ---------------------------------------------------------------- staff messages
export const staffMessageSchema = z.object({
  toUserId: z.uuid().nullable(),
  body: z.string().trim().min(1, 'Write a message').max(1000),
});
export const messagesReadSchema = z.object({ ids: z.array(z.uuid()).min(1).max(200) });

// ---------------------------------------------------------------- money accounts
export const moneyAccountKindSchema = z.enum(['cash', 'bank', 'card', 'wallet']);
export type MoneyAccountKind = z.infer<typeof moneyAccountKindSchema>;
export const moneyAccountSaveSchema = z.object({
  name: z.string().trim().min(1, 'Give the account a name').max(60),
  kind: moneyAccountKindSchema,
  /** null = every branch uses it (e.g. one bank account). */
  branchId: z.uuid().nullish(),
  number: z.string().trim().max(60).nullish(),
  openingBalance: z.union([z.string().trim().regex(/^-?\d{1,10}(\.\d{1,2})?$/, 'Enter an amount like 25000 or -1500.50'), z.literal('')]).optional(),
  openingDate: z.iso.date().optional(),
  version: z.number().int().min(1).optional(),
});
export const accountTransferSchema = z.object({
  fromAccountId: z.uuid(),
  toAccountId: z.uuid(),
  amount: money,
  date: z.iso.date().optional(),
  note: z.string().trim().max(200).nullish(),
}).refine((b) => b.fromAccountId !== b.toAccountId, { message: 'Choose two different accounts', path: ['toAccountId'] });
export interface MoneyAccount {
  id: string; name: string; kind: MoneyAccountKind; branchId: string | null; branchName: string | null; number: string | null;
  openingBalance: string; openingDate: string; archived: boolean; version: number;
  /** Only for owners and report readers. */
  balance: string | null;
}
export const MONEY_ACCOUNT_KIND_LABEL: Record<MoneyAccountKind, string> = { cash: 'Cash', bank: 'Bank', card: 'Card machine', wallet: 'Mobile wallet' };

/** A way guests may pay online (Settings → Online payment). */
export interface PayOption {
  id: string; branchId: string | null; branchName: string | null;
  accountId: string; accountName: string; accountKind: MoneyAccountKind; accountClosed: boolean;
  label: string; accountTitle: string | null; accountNumber: string | null; qrUrl: string | null; instructions: string | null;
  sortOrder: number; isActive: boolean; archived: boolean; version: number;
}
/** What a guest sees of a payment option. */
export interface GuestPayOption { id: string; label: string; accountTitle: string | null; accountNumber: string | null; qrUrl: string | null; instructions: string | null }
/** "I've paid": pending until staff confirm or reject it. */
export interface PayClaim {
  id: string; status: PayClaimStatus; amount: string; reference: string | null;
  optionId: string; optionLabel: string; partId: string | null; partLabel: string | null;
  rejectReason: string | null; createdAt: string; decidedAt: string | null;
}
/** The cashier's view of a claim. */
export interface StaffPayClaim extends PayClaim {
  billId: string; billNumber: string; sessionId: string; tableLabel: string; accountName: string; decidedBy: string | null;
}
