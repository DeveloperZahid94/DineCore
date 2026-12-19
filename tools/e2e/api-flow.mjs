#!/usr/bin/env node
/**
 * End-to-end API test against a RUNNING API (default http://localhost:3000).
 *   node tools/e2e/api-flow.mjs
 * Exercises the full MVP journey over HTTP + Socket.IO and asserts the
 * security rules. Creates its own uniquely-named restaurants each run.
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { join, resolve } from 'node:path';
import { io } from 'socket.io-client';
import sharp from 'sharp';

const root = resolve(import.meta.dirname, '..', '..');
if (existsSync(join(root, '.env'))) process.loadEnvFile(join(root, '.env'));
const BASE = process.env.API_URL ?? 'http://localhost:3000';
// This suite writes: it registers restaurants, creates a platform admin and applies
// migrations. Never against a shared or production server by accident.
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname) && !process.argv.includes('--allow-remote')) {
  console.error(`Refusing to run against ${BASE}: this suite creates data. Use tools/deploy/check.mjs for a read-only smoke test, or pass --allow-remote.`);
  process.exit(1);
}
const API = `${BASE}/api/v1`;
const ORIGIN = 'http://localhost:4201';
const run = Date.now().toString(36);
let passed = 0;

function ok(cond, label, extra) {
  if (!cond) {
    console.error(`✗ ${label}`, extra ?? '');
    process.exit(1);
  }
  passed++;
  console.log(`✓ ${label}`);
}

async function http(method, path, { token, guest, body, headers = {}, raw } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      ...(body && !raw ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(guest ? { 'X-Guest-Token': guest } : {}),
      ...headers,
    },
    body: raw ?? (body ? JSON.stringify(body) : undefined),
  });
  const text = await res.text();
  let json;
  try { json = text ? JSON.parse(text) : undefined; } catch { json = text; }
  return { status: res.status, body: json, headers: res.headers };
}

const waitFor = (socket, topic, ms = 3000) =>
  new Promise((resolveP, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout waiting for ${topic}`)), ms);
    const handler = (e) => {
      if (e.topic === topic) {
        clearTimeout(t);
        socket.off('event', handler);
        resolveP({ ...e, latency: Date.now() - started });
      }
    };
    const started = Date.now();
    socket.on('event', handler);
  });

// ------------------------------------------------------------------ setup
const reg = await http('POST', '/auth/register', {
  body: {
    restaurantName: `E2E Bistro ${run}`, slug: `e2e-${run}`, currency: 'PKR', ownerName: 'Owner',
    email: `owner-${run}@e2e.test`, password: 'correct-horse-battery', branchName: 'Main', timezone: 'Asia/Karachi',
  },
});
ok(reg.status === 201, 'owner registers a restaurant');
const owner = reg.body.accessToken;
const branchId = reg.body.user.branchIds[0];

const me = await http('GET', '/me', { token: owner });
ok(me.status === 200 && me.body.role_code === 'owner', 'GET /me');

const br = await http('GET', `/branches/${branchId}`, { token: owner });
ok((await http('PUT', `/branches/${branchId}/settings`, {
  token: owner, body: { version: br.body.version, requireOrderConfirmation: false },
})).status === 200, 'branch settings');
const taxDoc = (await http('GET', '/tax-settings', { token: owner })).body;
const taxSave = await http('PUT', '/tax-settings', { token: owner, body: {
  version: taxDoc.version, pricesIncludeTax: false, registrationLabel: 'GST No.', registrationNumber: '1234567-8',
  rules: [{ name: 'Service charge', kind: 'charge', rate: '5' }, { name: 'GST', kind: 'tax', rate: '16', appliesToCharges: true }] } });
ok(taxSave.status === 200 && taxSave.body.example.total === '1218.00', 'restaurant-wide taxes configured (1000 + 5% service + 16% GST = 1218)', taxSave.body);
ok((await http('PUT', '/tax-settings', { token: owner, body: { ...taxDoc, pricesIncludeTax: false, rules: [] } })).status === 409, 'stale tax settings are rejected');

const station = await http('POST', '/stations', { token: owner, body: { name: 'Grill', color: '#ff5500' } });
const cat = await http('POST', '/menu/categories', { token: owner, body: { name: 'Mains', icon: '🍛' } });

// Image upload is re-encoded to WebP; a renamed text file is rejected.
const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#ff8a3d' } }).png().toBuffer();
const fd = new FormData();
fd.append('file', new Blob([png], { type: 'image/png' }), 'dish.png');
const up = await http('POST', '/media', { token: owner, raw: fd });
ok(up.status === 201 && /\/media\/.+\.webp$/.test(up.body.url), 'image upload re-encoded to WebP');
const bad = new FormData();
bad.append('file', new Blob(['<script>alert(1)</script>'], { type: 'image/png' }), 'evil.png');
ok((await http('POST', '/media', { token: owner, raw: bad })).status === 415, 'non-image upload rejected by magic bytes');
ok((await fetch(`${BASE}${up.body.url}`)).headers.get('content-security-policy') === "default-src 'none'", 'media served with locked-down CSP');

const item = await http('POST', '/menu/items', {
  token: owner,
  body: {
    categoryId: cat.body.id, stationId: station.body.id, name: 'Karahi', description: 'Classic', basePrice: '1000',
    imageUrl: up.body.url, tags: ['spicy'],
    variants: [{ name: 'Half', price: '1000' }, { name: 'Full', price: '1800' }],
    addOnGroups: [{ name: 'Bread', minSelect: 0, maxSelect: 2, options: [{ name: 'Naan', price: '100' }] }],
  },
});
ok(item.status === 201, 'menu item with variants & add-ons');
const menu = await http('GET', '/menu', { token: owner });
const full = menu.body.items[0].variants.find((v) => v.name === 'Full');
const naan = menu.body.items[0].addOnGroups[0].options[0];

const area = await http('POST', `/branches/${branchId}/areas`, { token: owner, body: { name: 'Hall' } });
ok((await http('POST', `/branches/${branchId}/tables`, { token: owner, body: { areaId: area.body.id, label: 'T1', seats: 4 } })).status === 201, 'table created');
const floor = await http('GET', `/branches/${branchId}/floor`, { token: owner });
const qrToken = floor.body.tables[0].qrToken;
ok(/^[A-Za-z0-9_-]{43}$/.test(qrToken) && floor.body.tables[0].qrUrl.endsWith(qrToken), 'secure QR token issued');
const sheet = await http('GET', `/branches/${branchId}/qr-sheet`, { token: owner });
ok(sheet.body.items[0].image.startsWith('data:image/png;base64,'), 'printable QR sheet generated server-side');

// Staff invitation -> chef signs up -> chef token
const inv = await http('POST', '/staff', { token: owner, body: { email: `chef-${run}@e2e.test`, fullName: 'Chef', role: 'chef', branchIds: [branchId] } });
ok(inv.status === 201 && inv.body.inviteUrl, 'staff invited (email + dev link)');
const inviteToken = new URL(inv.body.inviteUrl).searchParams.get('token');
ok((await http('GET', `/auth/invites/${inviteToken}`)).body.restaurantName.startsWith('E2E Bistro'), 'invite preview');
const chefJoin = await http('POST', '/auth/invites/accept', { body: { token: inviteToken, password: 'chef-password-123' } });
ok(chefJoin.status === 201, 'chef accepts invitation and is signed in');
const chef = chefJoin.body.accessToken;
ok((await http('POST', '/menu/categories', { token: chef, body: { name: 'Hack' } })).status === 403, 'chef cannot edit the menu');

// ------------------------------------------------------------------ restaurant theme: the platform's to choose
{
  const t0 = (await http('GET', '/tenant', { token: owner })).body;
  ok(t0.theme === null, 'a new restaurant wears the default theme');
  const profile = { version: t0.version, name: t0.name, currency: t0.currency, locale: t0.locale, logoUrl: t0.logo_url, tagline: t0.tagline };
  const tried = await http('PUT', '/tenant', { token: owner, body: { ...profile, theme: 'ocean', brandColor: '#123456' } });
  const after = (await http('GET', '/tenant', { token: owner })).body;
  ok(tried.status === 200 && after.theme === null && after.brand_color === t0.brand_color, 'the restaurant\'s owner cannot change its theme or accent colour');
  ok((await http('PUT', `/platform/tenants/${after.id}/theme`, { token: owner, body: { theme: 'ocean' } })).status === 401, '…not through the platform either');
}

// ------------------------------------------------------------------ realtime
const staffSocket = io(`${BASE}/staff`, { path: '/realtime', auth: { token: chef }, transports: ['websocket'] });
await new Promise((r) => staffSocket.on('connect', r));
const joined = await staffSocket.emitWithAck('join', { branchId });
ok(joined.ok, 'chef socket joins own branch room');
ok(!(await staffSocket.emitWithAck('join', { branchId: randomUUID() })).ok, 'socket cannot join a foreign branch room');

// ------------------------------------------------------------------ guest ordering
ok((await http('GET', '/public/qr/thisIsNotARealQrTokenButLongEnough123')).status === 404, 'invalid QR rejected');
const qr = await http('GET', `/public/qr/${qrToken}`);
ok(qr.status === 200 && qr.body.tableLabel === 'T1' && !qr.body.unavailableReason, 'QR resolves to the table');
const joinRes = await http('POST', '/public/sessions', { body: { qrToken } });
ok(joinRes.status === 201 && joinRes.body.guestToken, 'guest joins the table session');
const guest = joinRes.body.guestToken;
const gmenu = await http('GET', '/public/menu', { guest });
ok(gmenu.body.items.length === 1 && gmenu.body.restaurant.currency === 'PKR', 'guest sees the live menu');
ok(Array.isArray(gmenu.body.items[0].allergens) && Array.isArray(gmenu.body.items[0].popularAddOnIds), 'guest menu carries allergens and popular extras');
const sugg = await http('GET', `/public/suggestions?items=${gmenu.body.items[0].id}`, { guest });
ok(sugg.status === 200 && Array.isArray(sugg.body.items), '"ordered together" suggestions for the cart');
ok((await http('GET', '/public/suggestions?items=not-a-uuid', { guest })).status === 400, 'suggestions reject malformed input');
ok((await http('GET', `/public/suggestions?items=${gmenu.body.items[0].id}`)).status === 401, 'suggestions need a table session');

const guestSocket = io(`${BASE}/guest`, { path: '/realtime', auth: { guestToken: guest }, transports: ['websocket'] });
await new Promise((r) => guestSocket.on('connect', r));

const idem = randomUUID();
const created = waitFor(staffSocket, 'order.created');
const order = await http('POST', '/public/orders', {
  guest, headers: { 'Idempotency-Key': idem },
  body: { items: [{ menuItemId: item.body.id, variantId: full.id, optionIds: [naan.id], quantity: 2, price: '1' }] },
});
ok(order.status === 201 && order.body.subtotal === '3800.00', 'guest order priced by the server (client price ignored)');
const evt = await created;
ok(evt.payload.orderNumber === order.body.orderNumber, `kitchen notified in real time (${evt.latency} ms)`);
const dup = await http('POST', '/public/orders', {
  guest, headers: { 'Idempotency-Key': idem },
  body: { items: [{ menuItemId: item.body.id, variantId: full.id, quantity: 9 }] },
});
ok(dup.status === 200 && dup.body.orderId === order.body.orderId, 'duplicate submission returns the same order');
ok((await http('POST', '/public/orders', { guest, body: { items: [{ menuItemId: item.body.id, variantId: full.id, quantity: 1 }] } })).status === 400, 'Idempotency-Key required');

// ------------------------------------------------------------------ kitchen
const board = await http('GET', `/branches/${branchId}/kitchen?stationId=${station.body.id}`, { token: chef });
const ticket = board.body.items[0];
ok(ticket && ticket.tableLabel === 'T1', 'ticket routed to the Grill station');
ok((await http('POST', `/tickets/${ticket.id}/status`, { token: chef, body: { status: 'served' } })).status === 403, 'chef cannot mark served');
await http('POST', `/tickets/${ticket.id}/status`, { token: chef, body: { status: 'accepted' } });
await http('POST', `/tickets/${ticket.id}/status`, { token: chef, body: { status: 'preparing' } });
const ready = waitFor(guestSocket, 'order.ready');
await http('POST', `/tickets/${ticket.id}/status`, { token: chef, body: { status: 'ready' } });
ok((await ready).payload.status === 'ready', 'guest notified the food is ready');

ok((await http('POST', `/orders/${order.body.orderId}/serve`, { token: owner })).body.status === 'served', 'order served');

// ------------------------------------------------------------------ billing
const before = (await http('GET', '/public/session', { guest })).body;
ok(!before.bill, 'no bill until the guest asks for it');
const reqBill = await http('POST', '/public/requests', { guest, body: { kind: 'bill' } });
ok(reqBill.status === 201, 'guest requests the bill');
const issued = (await http('GET', '/public/session', { guest })).body.bill;
ok(issued?.billNumber && issued.total === '4628.40' && issued.charges.length === 2 && issued.items.length > 0,
   'asking for the bill issues the final, itemised bill with every tax', issued);
const queue = await http('GET', `/branches/${branchId}/cashier`, { token: owner });
const sessionId = queue.body.items[0].sessionId;
ok(queue.body.items[0].billRequestedAt, 'cashier queue shows the bill request');
const bill = await http('POST', `/sessions/${sessionId}/bill`, { token: owner });
ok(bill.body.total === '4628.40' && bill.body.tax === '638.40', 'bill calculated server-side (tax & service)');
ok(bill.body.charges.map((c) => `${c.name}:${c.amount}`).join() === 'Service charge:190.00,GST:638.40' && bill.body.taxRegistration === 'GST No. 1234567-8', 'bill itemises each tax and shows the tax number');
const guestBill = (await http('GET', '/public/session', { guest })).body;
ok(guestBill.bill?.billNumber && guestBill.bill.charges.length === 2 && !guestBill.estimate, 'guest sees the issued bill on the phone');
ok((await http('POST', `/sessions/${sessionId}/close`, { token: owner })).status === 422, 'unpaid session cannot close');
const payKey = randomUUID();
const pay = await http('POST', `/bills/${bill.body.id}/payments`, { token: owner, headers: { 'Idempotency-Key': payKey }, body: { amount: '4628.40', tendered: '5000' } });
ok(pay.status === 201 && pay.body.changeDue === '371.60', 'cash payment with change');
const payDup = await http('POST', `/bills/${bill.body.id}/payments`, { token: owner, headers: { 'Idempotency-Key': payKey }, body: { amount: '4628.40', tendered: '5000' } });
ok(payDup.status === 200 && payDup.body.paymentId === pay.body.paymentId, 'duplicate payment collapsed');
const closed = waitFor(guestSocket, 'table.session.closed');
ok((await http('POST', `/sessions/${sessionId}/close`, { token: owner })).status === 204, 'session closed after payment');
await closed;
ok((await http('POST', '/public/orders', { guest, headers: { 'Idempotency-Key': randomUUID() }, body: { items: [{ menuItemId: item.body.id, variantId: full.id, quantity: 1 }] } })).status === 422, 'closed session cannot order');

// ------------------------------------------------------------------ guest reviews (session closed above: still allowed for 2 h)
{
  ok((await http('POST', '/public/review', { guest, body: { rating: 9 } })).status === 400, 'ratings are 1 to 5 stars');
  ok((await http('POST', '/public/review', { guest, body: { rating: 5, tags: ['hacked'] } })).status === 400, 'only known review tags');
  const rv = await http('POST', '/public/review', { guest, body: { rating: 4, food: 5, service: 4, tags: ['tasty_food', 'friendly_staff'], comment: 'Lovely karahi' } });
  ok(rv.status === 200 && rv.body.rating === 4, 'guest rates the visit right after paying');
  const rv2 = await http('POST', '/public/review', { guest, body: { rating: 5, tags: ['tasty_food'] } });
  ok(rv2.status === 200 && (await http('GET', '/public/session', { guest })).body.review?.rating === 5, 'guest can change their rating');
}

// ------------------------------------------------------------------ reports
const today = new Date().toISOString().slice(0, 10);
const yesterday = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
const tomorrow = new Date(Date.now() + 864e5).toISOString().slice(0, 10);
const sales = await http('GET', `/reports/sales?branchId=${branchId}&from=${yesterday}&to=${tomorrow}`, { token: owner });
ok(sales.body.days.some((d) => d.total === '4628.40'), 'sales report');
ok((await http('GET', `/branches/${branchId}/dashboard`, { token: owner })).body.ordersToday === 1, `dashboard (${today})`);
const revRep = await http('GET', `/reports/reviews?branchId=${branchId}&from=${yesterday}&to=${tomorrow}`, { token: owner });
ok(revRep.status === 200 && revRep.body.count === 1 && Number(revRep.body.average) === 5 && revRep.body.latest[0].tags[0] === 'tasty_food', 'reviews report', revRep.body);
ok((await http('GET', `/reports/reviews?branchId=${branchId}&from=${yesterday}&to=${tomorrow}`, { token: chef })).status === 403, 'a chef cannot read reviews');
{
  // Finance books (R__61): every report tells the same story about the same money.
  const range = `from=${yesterday}&to=${tomorrow}`;
  const get = (path, token = owner) => http('GET', `/reports/${path}${path.includes('?') ? '&' : '?'}${range}`, { token });
  const [pnl, book, items, tax, reg, cash, exp] = await Promise.all([
    get('profit-loss'), get('sales-book'), get('item-sales'), get('tax'), get('bill-register?limit=1'), get('accounts'), get('expense-book'),
  ]);
  ok([pnl, book, items, tax, reg, cash, exp].every((r) => r.status === 200), 'finance reports answer',
     [pnl, book, items, tax, reg, cash, exp].map((r) => r.status));
  const cents = (v) => Math.round(Number(v) * 100);
  ok(cents(pnl.body.income.grossReceipts) === cents(book.body.totals.total) && cents(book.body.totals.total) === cents(reg.body.totals.total)
     && cents(tax.body.totals.tax) === cents(pnl.body.income.taxCollected), 'profit & loss, sales, register and tax agree',
     { pnl: pnl.body.income, book: book.body.totals, reg: reg.body.totals });
  ok(cents(pnl.body.income.total) === cents(book.body.totals.netSales) + cents(book.body.totals.serviceCharges)
     && cents(pnl.body.income.netSales) + cents(pnl.body.income.serviceCharges) + cents(pnl.body.income.taxCollected) === cents(pnl.body.income.grossReceipts),
     'income is net sales plus service charges; tax is not income');
  ok(reg.body.items.length === 1 && reg.body.total >= 1 && reg.body.head.restaurant, 'bill register pages and names the restaurant');
  ok(items.body.totals.quantity > 0 && cents(cash.body.totals.in) === cents(book.body.payments.reduce((a, p) => a + Number(p.amount), 0))
     && cents(cash.body.totals.in) === cents(book.body.byAccount.reduce((a, p) => a + Number(p.amount), 0)),
     'item sales, payments by account and the accounts report agree');
  ok(pnl.body.expenses === null || cents(pnl.body.expenses.total) === cents(exp.body.totals.amount), 'profit & loss expenses = expense book');
  ok((await get('bill-register?status=open')).status === 400 && (await get('bill-register?limit=60000')).status === 400
     && (await get('expense-book?salaries=maybe')).status === 400, 'report filters are checked');
  ok((await http('GET', `/reports/payroll-book?${range}`, { token: owner })).status === 400
     && (await http('GET', `/reports/payroll-book?branchId=${branchId}&${range}`, { token: owner })).status === 200, 'payroll report needs a branch');
  const refused = await Promise.all(['profit-loss', 'sales-book', 'tax', 'bill-register', 'accounts', 'expense-book'].map((x) => get(x, chef)));
  ok(refused.every((r) => r.status === 403) && (await http('GET', `/reports/payroll-book?branchId=${branchId}&${range}`, { token: chef })).status === 403,
     'a chef cannot read the finance reports', refused.map((r) => r.status));
}
{
  const range = `from=${yesterday}&to=${tomorrow}`;
  const list = await http('GET', `/bills?branchId=${branchId}&${range}`, { token: owner });
  ok(list.status === 200 && list.body.items.length >= 1 && Number(list.body.summary.collected) >= 4628.4, 'bill history with a summary', list.body.summary);
  const no = list.body.items[0].billNumber;
  const found = await http('GET', `/bills?branchId=${branchId}&${range}&q=${encodeURIComponent(no)}`, { token: owner });
  ok(found.body.items.length === 1 && found.body.items[0].billNumber === no, 'search finds a bill by its number');
  ok((await http('GET', `/bills?branchId=${branchId}&${range}&status=void`, { token: owner })).body.items.every((x) => x.status === 'void'), 'status filter');
  ok((await http('GET', `/bills?branchId=${branchId}&${range}`, { token: chef })).status === 403, 'a chef cannot see bill history');
  const op = await http('GET', `/branches/${branchId}/orders/page?scope=all&limit=1&offset=0`, { token: owner });
  ok(op.status === 200 && op.body.items.length === 1 && op.body.total >= 1, 'orders come one page at a time, with a total', op.body.total);
  const first = (await http('GET', `/orders/${order.body.orderId}`, { token: owner })).body;
  const byNo = await http('GET', `/branches/${branchId}/orders/page?scope=all&q=%23${first.orderNumber}`, { token: owner });
  ok(byNo.body.items.some((x) => x.id === first.id), 'order search covers every order, not just the loaded page');
  const ap = await http('GET', '/audit/page?limit=5&q=payment', { token: owner });
  ok(ap.status === 200 && ap.body.items.length >= 1 && ap.body.items.every((e) => e.action.includes('payment')) && ap.body.total >= ap.body.items.length,
     'audit log search with paging');
  ok((await http('GET', '/audit/page?actions=DROP%20TABLE', { token: owner })).status === 400, 'audit search refuses odd input');
}

// ------------------------------------------------------------------ per-dish tracking
{
  const g2 = (await http('POST', '/public/sessions', { body: { qrToken } })).body.guestToken;
  const dish = (await http('GET', '/public/menu', { guest: g2 })).body.items[0];
  const line = (note) => ({ menuItemId: dish.id, variantId: dish.variants[0]?.id ?? null, optionIds: [], quantity: 1, note });
  const two = await http('POST', '/public/orders', { guest: g2, headers: { 'Idempotency-Key': randomUUID() },
    body: { items: [line('first'), line('second')] } });
  ok(two.status === 201 && two.body.serveTogether === false, 'orders default to "each dish when ready"');
  const tog = await http('POST', '/public/orders', { guest: g2, headers: { 'Idempotency-Key': randomUUID() },
    body: { items: [line('a')], serveTogether: true } });
  ok(tog.status === 201 && tog.body.serveTogether === true, 'guest can ask for everything together');
  const doc = (await http('GET', `/orders/${two.body.orderId}`, { token: owner })).body;
  ok(doc.items.length === 2 && doc.items.every((i) => i.prepMinutes > 0 && i.readyBy), 'each dish has its own estimate');
  const [d1, d2] = doc.items;
  ok((await http('POST', `/order-items/${d1.id}/status`, { token: owner, body: { status: 'ready' } })).status === 200, 'kitchen finishes one dish');
  ok((await http('POST', '/order-items/serve', { token: owner, body: { itemIds: [d2.id] } })).status === 422, 'a dish that is not ready cannot be served');
  const served = await http('POST', '/order-items/serve', { token: owner, body: { itemIds: [d1.id] } });
  ok(served.status === 200 && served.body.served === 1, 'waiter serves the ready dish while the other cooks');
  const mine = (await http('GET', '/public/session', { guest: g2 })).body.orders.find((o) => o.id === two.body.orderId);
  ok(mine.itemsServed === 1 && mine.items.some((i) => i.status === 'served') && mine.items.some((i) => i.status === 'pending'),
     'guest sees each dish separately');
}

// ------------------------------------------------------------------ isolation
const other = await http('POST', '/auth/register', {
  body: { restaurantName: `Other ${run}`, slug: `other-${run}`, currency: 'USD', ownerName: 'B', email: `b-${run}@e2e.test`, password: 'correct-horse-battery', branchName: 'Downtown', timezone: 'UTC' },
});
ok(other.status === 201, 'second tenant registers', other.body);
const b = other.body.accessToken;
ok((await http('GET', `/bills/${bill.body.id}`, { token: b })).status === 404, 'tenant B cannot read tenant A bill');
ok((await http('GET', `/bills?branchId=${branchId}&from=${yesterday}&to=${tomorrow}`, { token: b })).status === 404, 'tenant B cannot list tenant A bills');
ok((await http('GET', `/branches/${branchId}/kitchen`, { token: b })).status === 404, 'tenant B cannot read tenant A kitchen');
ok((await http('GET', `/orders/${order.body.orderId}`, { token: b })).status === 404, 'tenant B cannot read tenant A order');
{
  // An owner's "all branches" covers only their own restaurant: naming another restaurant's branch joins no shared room.
  const bSocket = io(`${BASE}/staff`, { path: '/realtime', auth: { token: b }, transports: ['websocket'] });
  await new Promise((r) => bSocket.on('connect', r));
  await bSocket.emitWithAck('join', { branchId });
  let leaked = false;
  bSocket.on('event', (e) => { if (e.topic === 'menu.availability') leaked = true; });
  const seen = waitFor(staffSocket, 'menu.availability');
  await http('POST', `/menu/items/${item.body.id}/availability`, { token: owner, body: { branchId, available: true } });
  await seen;
  await new Promise((r) => setTimeout(r, 300));
  ok(!leaked, 'tenant B\'s owner cannot follow tenant A\'s branch in real time');
  bSocket.close();
}
ok((await http('GET', '/public/menu', { guest: 'x'.repeat(43) })).status === 401, 'forged guest token rejected');

// ------------------------------------------------------------------ table management
{
  const mk = async (label, seats) => (await http('POST', `/branches/${branchId}/tables`, { token: owner, body: { areaId: area.body.id, label, seats } })).body.id;
  const t2 = await mk('T2', 4);
  const t3 = await mk('T3', 8);
  const t4 = await mk('T4', 2);
  let fl = (await http('GET', `/branches/${branchId}/floor`, { token: owner })).body;
  const byLabel = (f, l) => f.tables.find((t) => t.label === l);
  const layout = await http('PUT', `/branches/${branchId}/floor-layout`, { token: owner,
    body: { items: fl.tables.map((t, i) => ({ id: t.id, version: t.version, x: 20 + i * 15, y: 50, shape: i % 2 ? 'round' : 'square' })) } });
  ok(layout.status === 200 && layout.body.saved === fl.tables.length, 'floor plan positions saved');
  fl = (await http('GET', `/branches/${branchId}/floor`, { token: owner })).body;
  ok(byLabel(fl, 'T2').posX === 35 && byLabel(fl, 'T2').shape === 'round' && typeof fl.stats.turnsToday === 'number', 'floor returns positions, shapes and dining stats');

  const main = byLabel(fl, 'T1').session.id;
  await http('POST', `/tables/${t2}/session`, { token: owner });
  const merged = await http('POST', `/sessions/${main}/merge`, { token: owner, body: { tableId: t2, reason: 'Big party' } });
  ok(merged.status === 200, 'tables merged into one bill');
  const g3 = (await http('POST', '/public/sessions', { body: { qrToken: byLabel(fl, 'T2').qrToken } })).body;
  ok(g3.sessionId === main, 'scanning a merged table joins the main table', g3);
  ok((await http('POST', `/sessions/${main}/transfer`, { token: owner, body: { toTableId: t2 } })).status === 409, 'cannot move guests onto a busy table');
  ok((await http('POST', `/sessions/${main}/transfer`, { token: owner, body: { toTableId: t3, reason: 'Needs more room' } })).status === 200, 'guests moved to a bigger table');
  fl = (await http('GET', `/branches/${branchId}/floor`, { token: owner })).body;
  ok(byLabel(fl, 'T3').session?.id === main && !byLabel(fl, 'T1').session && !byLabel(fl, 'T2').linkedTo, 'old tables are free after the move');

  const dish = menu.body.items[0];
  const staffOrder = await http('POST', `/tables/${t4}/orders`, { token: owner, headers: { 'Idempotency-Key': randomUUID() },
    body: { items: [{ menuItemId: dish.id, variantId: full.id, optionIds: [], quantity: 1 }] } });
  const moved = await http('POST', `/orders/${staffOrder.body.orderId}/move`, { token: owner, body: { toTableId: t3, reason: 'Wrong table' } });
  ok(moved.status === 200 && moved.body.sessionId === main, 'an order moves to another table');
  const movedDoc = (await http('GET', `/orders/${staffOrder.body.orderId}`, { token: owner })).body;
  ok(movedDoc.tableLabel === 'T3' && movedDoc.events.some((e) => e.note === 'Moved from table T4 to table T3 — Wrong table'), 'the order keeps a history of the move');
  const history = (await http('GET', `/branches/${branchId}/table-moves`, { token: owner })).body.items;
  ok(history.length === 3 && history[0].kind === 'order_move' && history[0].movedBy, 'move history lists who moved what', history);

  const at = new Date(Date.now() + 2 * 3600e3).toISOString();
  const res = await http('POST', `/branches/${branchId}/reservations`, { token: owner, body: { guestName: 'Ayesha', guestPhone: '+92 300 0000000', partySize: 2, startsAt: at, tableId: t4 } });
  ok(res.status === 201 && res.body.status === 'booked' && res.body.tableLabel === 'T4', 'reservation booked on a table');
  ok((await http('POST', `/branches/${branchId}/reservations`, { token: owner, body: { guestName: 'Bilal', partySize: 2, startsAt: at, tableId: t4 } })).status === 409, 'double booking refused');
  const bookingDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi' }).format(new Date(at)); // the branch's local day
  ok((await http('GET', `/branches/${branchId}/reservations?day=${bookingDay}`, { token: owner })).body.items.length === 1, 'the day\'s bookings listed');
  ok((await http('POST', `/reservations/${res.body.id}/status`, { token: owner, body: { version: res.body.version, status: 'cancelled' } })).body.status === 'cancelled', 'booking cancelled');
  const turn = await http('GET', `/reports/tables?branchId=${branchId}&from=${yesterday}&to=${tomorrow}`, { token: owner });
  ok(turn.status === 200 && turn.body.turns >= 1 && turn.body.byTable.length === 4 && turn.body.moves.merge === 1, 'table turnover report', turn.body);

  ok((await http('POST', `/sessions/${main}/transfer`, { token: b, body: { toTableId: t2 } })).status === 404, 'tenant B cannot move tenant A guests');
  ok((await http('POST', `/orders/${staffOrder.body.orderId}/move`, { token: b, body: { toTableId: t2 } })).status === 404, 'tenant B cannot move tenant A orders');
  ok((await http('GET', `/branches/${branchId}/reservations`, { token: b })).status === 404, 'tenant B cannot read tenant A bookings');
  ok((await http('POST', `/sessions/${main}/merge`, { token: chef, body: { tableId: t4 } })).status === 403, 'a chef cannot merge tables');
}

// ------------------------------------------------------------------ expenses
{
  const X = (path, body, key) => http('POST', path, { token: owner, body, headers: key ? { 'Idempotency-Key': key } : {} });
  const sup = await X('/suppliers', { name: `Veg ${run}`, phone: '0300 1234567' });
  ok(sup.status === 201 && sup.body.id, 'supplier added');
  const cashKey = randomUUID();
  const cash = await X(`/branches/${branchId}/expenses`, { category: 'Gas', amount: '2500', paidNow: '2500', method: 'cash' }, cashKey);
  ok(cash.status === 201 && cash.body.status === 'paid', 'cash expense saved as paid');
  ok((await X(`/branches/${branchId}/expenses`, { category: 'Gas', amount: '2500', paidNow: '2500', method: 'cash' }, cashKey)).status === 200, 'same expense sent twice is saved once');
  ok((await X(`/branches/${branchId}/expenses`, { category: 'Gas', amount: '100' })).status === 400, 'an expense needs an Idempotency-Key');
  ok((await X(`/branches/${branchId}/expenses`, { category: 'Gas', amount: '900' }, randomUUID())).body.error?.code === 'supplier_required', 'credit needs a supplier');
  const credit = await X(`/branches/${branchId}/expenses`, { category: 'Vegetables', supplierId: sup.body.id, amount: '8000', paidNow: '3000', method: 'bank' }, randomUUID());
  ok(credit.status === 201 && credit.body.status === 'partial' && credit.body.due === '5000.00', 'part-paid expense owes the rest to the supplier', credit.body);
  const adv = await X(`/branches/${branchId}/supplier-advances`, { supplierId: sup.body.id, amount: '2000', method: 'cash' }, randomUUID());
  ok(adv.status === 201 && adv.body.advance === '2000.00', 'advance given to the supplier');
  ok((await X(`/expenses/${credit.body.id}/payments`, { amount: '2500', method: 'advance' }, randomUUID())).body.error?.code === 'advance_short', 'cannot spend more advance than held');
  const fromAdv = await X(`/expenses/${credit.body.id}/payments`, { amount: '2000', method: 'advance' }, randomUUID());
  ok(fromAdv.status === 201 && fromAdv.body.due === '3000.00' && fromAdv.body.advanceAvailable === '0.00', 'bill paid partly from the advance');
  ok((await X(`/expenses/${credit.body.id}/payments`, { amount: '3000.01', method: 'cash' }, randomUUID())).body.error?.code === 'overpaid', 'cannot pay more than owed');
  const list = await http('GET', `/expenses?branchId=${branchId}&from=${yesterday}&to=${tomorrow}&status=owed`, { token: owner });
  ok(list.status === 200 && list.body.total === 1 && list.body.summary.owed === '3000.00', 'owed filter and summary', list.body.summary);
  const sups = (await http('GET', `/branches/${branchId}/suppliers`, { token: owner })).body;
  ok(sups.find((s) => s.id === sup.body.id)?.owed === '3000.00', 'supplier list shows what is owed');
  const rep = await http('GET', `/expense-report?branchId=${branchId}&from=${yesterday}&to=${tomorrow}`, { token: owner });
  ok(rep.status === 200 && rep.body.spent === '10500.00' && rep.body.paidOut === '7500.00' && rep.body.owedNow === '3000.00' && rep.body.sales !== null,
     'expense report totals (spent, paid out, owed, sales)', rep.body);
  ok((await X(`/expenses/${cash.body.id}/void`, { reason: 'Entered by mistake' })).status === 204, 'expense voided with a reason');
  ok((await http('GET', `/expenses?branchId=${branchId}&from=${yesterday}&to=${tomorrow}`, { token: chef })).status === 403, 'a chef cannot see expenses');
  ok((await http('GET', `/expenses/${credit.body.id}`, { token: b })).status === 404, 'tenant B cannot read tenant A expense');
  ok((await http('GET', `/suppliers/${sup.body.id}/ledger?branchId=${branchId}`, { token: b })).status === 404, 'tenant B cannot read tenant A supplier');
}

// ------------------------------------------------------------------ money accounts
{
  // Every payment and expense names its account (R__65); balances and the statement agree.
  const A = (method, path, body, key, token = owner) => http(method, path, { token, body, headers: key ? { 'Idempotency-Key': key } : {} });
  const bank = await A('POST', '/money-accounts', { name: `Bank ${run}`, kind: 'bank', openingBalance: '1000', openingDate: yesterday });
  ok(bank.status === 201 && bank.body.balance === '1000.00', 'an owner adds a bank account with an opening balance', bank.body);
  ok((await A('POST', '/money-accounts', { name: `bank ${run}`, kind: 'bank' })).status === 409, 'account names are unique');
  const list = (await A('GET', `/branches/${branchId}/money-accounts`)).body;
  const drawer = list.find((a) => a.kind === 'cash');
  ok(list.some((a) => a.id === bank.body.id) && !!drawer, 'the branch lists its cash drawer and the bank', list.map((a) => a.name));
  const rent = await A('POST', `/branches/${branchId}/expenses`, { category: 'Rent', amount: '400', paidNow: '400', accountId: bank.body.id }, randomUUID());
  ok(rent.status === 201 && rent.body.payments?.[0]?.account === `Bank ${run}`, 'an expense says it was paid from the bank', rent.body.payments);
  const moveKey = randomUUID();
  const mv = await A('POST', '/account-transfers', { fromAccountId: drawer.id, toAccountId: bank.body.id, amount: '100', note: 'Deposit' }, moveKey);
  const again = await A('POST', '/account-transfers', { fromAccountId: drawer.id, toAccountId: bank.body.id, amount: '100', note: 'Deposit' }, moveKey);
  ok(mv.status === 201 && again.status === 200 && again.body.id === mv.body.id, 'money moved once, even when sent twice');
  const balance = (await A('GET', '/money-accounts')).body.find((a) => a.id === bank.body.id)?.balance;
  ok(balance === '700.00', 'bank balance = opening − rent + deposit', balance);
  const st = await A('GET', `/reports/accounts?from=${yesterday}&to=${tomorrow}&accountId=${bank.body.id}`);
  ok(st.status === 200 && st.body.accounts[0]?.closing === '700.00' && st.body.entries.at(-1)?.balance === '700.00',
     'the bank statement ends on its balance', st.body.accounts);
  ok((await A('POST', `/money-accounts/${bank.body.id}/archive`)).status === 422, 'an account with money in it cannot be closed');
  const chefMove = await A('POST', '/account-transfers', { fromAccountId: drawer.id, toAccountId: bank.body.id, amount: '1' }, randomUUID(), chef);
  ok((await A('GET', `/branches/${branchId}/money-accounts`, undefined, undefined, chef)).status === 403
     && (await A('POST', '/money-accounts', { name: 'Mine', kind: 'cash' }, undefined, chef)).status === 403 && chefMove.status === 403,
     'a chef cannot see, add or move money', chefMove.status);
  ok((await A('GET', `/branches/${branchId}/money-accounts`, undefined, undefined, b)).status === 404
     && (await A('POST', '/account-transfers', { fromAccountId: drawer.id, toAccountId: bank.body.id, amount: '1' }, randomUUID(), b)).status === 404,
     'another restaurant cannot see or move our money');
}

// ------------------------------------------------------------------ sign-in: one device at a time, idle limit
{
  const email = `kim-${run}@e2e.test`;
  const iv = await http('POST', '/staff', { token: owner, body: { email, fullName: 'Kim Lee', role: 'cashier', branchIds: [branchId] } });
  const accepted = await http('POST', '/auth/invites/accept', { body: { token: new URL(iv.body.inviteUrl).searchParams.get('token'), password: 'cashier-password-123' } });
  const first = accepted.body.accessToken;
  const firstCookie = /dc_rt=([^;]+)/.exec(accepted.headers.get('set-cookie') ?? '')?.[1];
  ok(accepted.status === 201 && typeof accepted.body.user.sessionId === 'string' && accepted.body.user.idleMinutes === null, 'a sign-in names its session; no idle limit yet');
  const phone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
  ok((await http('POST', '/auth/login', { body: { email, password: 'wrong-password-1' }, headers: { 'User-Agent': phone } })).status === 401,
    'a wrong password says nothing about other devices');
  const asked = await http('POST', '/auth/login', { body: { email, password: 'cashier-password-123' }, headers: { 'User-Agent': phone } });
  ok(asked.status === 409 && asked.body.error.code === 'session_active' && asked.body.error.details.find((d) => d.path === 'device')?.message === 'another device',
    'signing in on a second device asks first', asked.body);
  ok((await http('GET', '/me', { token: first })).status === 200, 'asking does not sign the first device out');

  const kimSocket = io(`${BASE}/staff`, { path: '/realtime', auth: { token: first }, transports: ['websocket'] });
  await new Promise((r) => kimSocket.on('connect', r));
  const told = waitFor(kimSocket, 'session.ended');
  const second = await http('POST', '/auth/login', { body: { email, password: 'cashier-password-123', replace: true }, headers: { 'User-Agent': phone } });
  ok(second.status === 200 && second.body.user.sessionId !== accepted.body.user.sessionId, 'confirmed: signed in on the second device');
  const notice = await told;
  ok(notice.payload.sessionId === accepted.body.user.sessionId && notice.payload.reason === 'replaced', `the first device is told at once (${notice.latency} ms)`);
  kimSocket.close();
  const gone = await http('GET', '/me', { token: first });
  ok(gone.status === 401 && gone.body.error.code === 'session_replaced', 'the first device\'s token stops working at once', gone.body);
  const refreshGone = await http('POST', '/auth/refresh', { headers: { Origin: ORIGIN, 'X-Dinecore-Client': '1', Cookie: `dc_rt=${firstCookie}` } });
  ok(refreshGone.status === 401 && refreshGone.body.error.code === 'session_replaced', 'and it cannot refresh, and is told why');
  const kim = second.body.accessToken;
  ok((await http('GET', '/me', { token: kim })).status === 200, 'the second device works');

  // The rules, set by the owner.
  ok((await http('GET', '/tenant/security', { token: kim })).status === 403, 'a cashier cannot see the sign-in rules');
  const rules = await http('GET', '/tenant/security', { token: owner });
  ok(rules.status === 200 && rules.body.idleMinutes === null && rules.body.oneDevice === true, 'defaults: no idle limit, one device at a time');
  ok((await http('PUT', '/tenant/security', { token: owner, body: { version: rules.body.version, idleMinutes: 1, oneDevice: true } })).status === 400, 'an idle limit under 2 minutes is refused');
  ok((await http('PUT', '/tenant/security', { token: kim, body: { version: rules.body.version, idleMinutes: 15, oneDevice: true } })).status === 403, 'a cashier cannot change them');
  const saved = await http('PUT', '/tenant/security', { token: owner, body: { version: rules.body.version, idleMinutes: 15, oneDevice: false } });
  ok(saved.status === 200 && saved.body.version > rules.body.version, 'owner sets 15 minutes and allows several devices');
  const third = await http('POST', '/auth/login', { body: { email, password: 'cashier-password-123' } });
  ok(third.status === 200 && third.body.user.idleMinutes === 15, 'several devices allowed: no question, and the idle limit travels with the sign-in');
  ok((await http('GET', '/me', { token: kim })).status === 200 && (await http('GET', '/me', { token: third.body.accessToken })).status === 200, 'both devices work');
  ok((await http('GET', '/tenant/security', { token: b })).body.idleMinutes === null, 'another restaurant keeps its own rules');

  // Signing out ends that device only; the owner signs in again later in this run, so leave several devices allowed.
  await http('POST', '/auth/logout', { headers: { Origin: ORIGIN, 'X-Dinecore-Client': '1', Cookie: /dc_rt=[^;]+/.exec(third.headers.get('set-cookie'))[0] } });
  const loggedOut = await http('GET', '/me', { token: third.body.accessToken });
  ok(loggedOut.status === 401 && loggedOut.body.error.code === 'session_ended', 'a signed-out token stops at once');
  const lateChange = await http('POST', '/auth/change-password', { token: third.body.accessToken, body: { currentPassword: 'cashier-password-123', newPassword: 'cashier-password-456' } });
  ok(lateChange.status === 401 && lateChange.body.error.code === 'session_ended', 'a signed-out token cannot change the password (or open a new sign-in)');
  ok((await http('GET', '/me', { token: kim })).status === 200, 'the other device stays signed in');
  ok((await http('PUT', '/tenant/security', { token: owner, body: { version: saved.body.version, idleMinutes: null, oneDevice: false } })).status === 200, 'idle limit off again');
}

// ------------------------------------------------------------------ staff added with a temporary password; resets by a manager
{
  const email = `temp-chef-${run}@e2e.test`;
  const made = await http('POST', '/staff', { token: owner, body: { email, fullName: 'Tariq Chef', role: 'chef', branchIds: [branchId], access: 'password' } });
  ok(made.status === 201 && /^[A-Za-z0-9]{4}(-[A-Za-z0-9]{4}){3}$/.test(made.body.credentials?.tempPassword) && made.body.emailed === false
    && made.headers.get('cache-control') === 'no-store', 'owner adds a chef with a temporary password (shown once, not emailed)', made.body);
  const temp = made.body.credentials.tempPassword;
  const listed = (await http('GET', '/staff', { token: owner })).body.items.find((x) => x.id === made.body.id);
  ok(listed?.status === 'active' && listed.temporaryPassword === true, 'they are active at once, on a temporary password');
  const first = await http('POST', '/auth/login', { body: { email, password: temp } });
  ok(first.status === 200 && first.body.user.mustChangePassword === true, 'they sign in and must choose their own password');
  const cp = await http('POST', '/auth/change-password', { token: first.body.accessToken, headers: { Origin: ORIGIN, 'X-Dinecore-Client': '1' },
    body: { currentPassword: temp, newPassword: 'tariq-own-password-1' } });
  ok(cp.status === 200 && cp.body.user.mustChangePassword === false, 'and then work normally');

  const reset = await http('POST', `/staff/${made.body.id}/reset-password`, { token: owner, body: { sendEmail: true } });
  ok(reset.status === 200 && reset.body.credentials.tempPassword !== temp && typeof reset.body.emailed === 'boolean', 'owner resets the chef\'s password (and can email it)');
  const gone = await http('GET', '/me', { token: cp.body.accessToken });
  ok(gone.status === 401, 'the chef is signed out at once', gone.body);
  ok((await http('POST', '/auth/login', { body: { email, password: 'tariq-own-password-1' } })).status === 401, 'the old password no longer works');
  const again = await http('POST', '/auth/login', { body: { email, password: reset.body.credentials.tempPassword } });
  ok(again.status === 200 && again.body.user.mustChangePassword === true, 'the new temporary password works and must be changed');

  // ---- pages and planned shift (V038): pages narrow the role, enforced by the database
  {
    const pemail = `pages-${run}@e2e.test`;
    const pm = await http('POST', '/staff', { token: owner, body: { email: pemail, fullName: 'Pia Manager', role: 'branch_manager', branchIds: [branchId],
      access: 'password', pages: ['kitchen', 'orders', 'expenses'], shift: { code: 'night', starts: '20:00', ends: '04:00' } } });
    const row = (await http('GET', '/staff', { token: owner })).body.items.find((x) => x.id === pm.body.id);
    ok(pm.status === 201 && JSON.stringify(row?.pages) === '["expenses","kitchen","orders"]' && row?.shift?.code === 'night' && row?.shift?.ends === '04:00',
      'a manager is added with two pages and a night shift', row);
    const pin = await http('POST', '/auth/login', { body: { email: pemail, password: pm.body.credentials.tempPassword } });
    const pcp = await http('POST', '/auth/change-password', { token: pin.body.accessToken, headers: { Origin: ORIGIN, 'X-Dinecore-Client': '1' },
      body: { currentPassword: pm.body.credentials.tempPassword, newPassword: 'pia-own-password-1' } });
    const pt2 = pcp.body.accessToken, pu = pcp.body.user;
    ok(JSON.stringify(pu.pages) === '["expenses","kitchen","orders"]' && pu.permissions.includes('kitchen.operate') && !pu.permissions.includes('report.read')
      && !pu.permissions.includes('staff.manage'), 'their sign-in carries only what those pages need', pu.permissions);
    const spent = `/expenses?from=2026-01-01&to=2026-12-31`;
    ok((await http('GET', `/branches/${branchId}/orders`, { token: pt2 })).status === 200 && (await http('GET', spent, { token: pt2 })).status === 200,
      'the Orders and Expenses pages work for them');
    ok((await http('GET', `/branches/${branchId}/dashboard`, { token: pt2 })).status === 403 && (await http('GET', '/staff', { token: pt2 })).status === 403,
      'pages not given are refused by the API, though the role has them');
    ok((await http('PUT', `/staff/${pm.body.id}`, { token: owner, body: { version: row.version, fullName: 'Pia Manager', role: 'branch_manager', branchIds: [branchId],
      status: 'active', pages: ['orders'] } })).status === 400, 'pages and shift are saved together');
    const fresh = (await http('GET', '/staff', { token: owner })).body.items.find((x) => x.id === pm.body.id);
    const upd = await http('PUT', `/staff/${pm.body.id}`, { token: owner, body: { version: fresh.version, fullName: 'Pia Manager', role: 'branch_manager',
      branchIds: [branchId], status: 'active', pages: ['orders', 'dashboard'], shift: null } });
    ok(upd.status === 200, 'the owner changes their pages and clears the shift', upd.body);
    const kb = await http('GET', spent, { token: pt2 });
    ok(kb.status === 403, 'a page taken away (Expenses) stops working at once: the database checks it live', kb.status);
    const pin2 = await http('POST', '/auth/login', { body: { email: pemail, password: 'pia-own-password-1', replace: true } });
    ok(JSON.stringify(pin2.body.user?.pages) === '["dashboard","orders"]'
      && (await http('GET', `/branches/${branchId}/dashboard`, { token: pin2.body.accessToken })).status === 200,
      'a page given works from their next sign-in or token refresh');
    ok((await http('POST', '/staff', { token: owner, body: { email: `bad-${run}@e2e.test`, fullName: 'Bad', role: 'waiter', branchIds: [branchId], pages: ['root'] } })).status === 400
      && (await http('POST', '/staff', { token: owner, body: { email: `bad2-${run}@e2e.test`, fullName: 'Bad', role: 'waiter', branchIds: [branchId],
        shift: { code: 'night', starts: '20:00', ends: '20:00' } } })).status === 400, 'unknown pages and a zero-length shift are refused');
    ok((await http('PUT', `/staff/${pm.body.id}`, { token: b, body: { version: 99, fullName: 'X', role: 'waiter', branchIds: [], status: 'active', pages: [], shift: null } })).status === 404,
      'another restaurant cannot change them');
  }

  const invited = await http('POST', '/staff', { token: owner, body: { email: `late-${run}@e2e.test`, fullName: 'Late Joiner', role: 'waiter', branchIds: [branchId] } });
  const act = await http('POST', `/staff/${invited.body.id}/reset-password`, { token: owner, body: { sendEmail: false } });
  ok(act.status === 200 && (await http('GET', '/staff', { token: owner })).body.items.find((x) => x.id === invited.body.id)?.status === 'active',
    'an invitation never accepted is activated with a temporary password');
  ok((await http('POST', '/auth/invites/accept', { body: { token: new URL(invited.body.inviteUrl).searchParams.get('token'), password: 'late-password-123' } })).status >= 400,
    'and the old invitation link stops working');
  const never = await http('POST', '/staff', { token: owner, body: { email: `never-${run}@e2e.test`, fullName: 'Never Joined', role: 'waiter', branchIds: [branchId] } });
  const neverRow = (await http('GET', '/staff', { token: owner })).body.items.find((x) => x.id === never.body.id);
  const neverGone = await http('POST', `/staff/${never.body.id}/archive`, { token: owner, body: { version: neverRow.version } });
  ok(neverGone.status === 204 && !(await http('GET', '/staff', { token: owner })).body.items.some((x) => x.id === never.body.id),
    'someone invited who never set a password can be removed', neverGone.body);
  ok((await http('POST', '/auth/invites/accept', { body: { token: new URL(never.body.inviteUrl).searchParams.get('token'), password: 'never-password-123' } })).status >= 400,
    'and their invitation link stops working');

  ok((await http('POST', `/staff/${made.body.id}/reset-password`, { token: chef, body: { sendEmail: false } })).status === 403, 'a chef cannot reset passwords');
  const self = await http('POST', `/staff/${reg.body.user.id}/reset-password`, { token: owner, body: { sendEmail: false } });
  ok(self.status === 422 && self.body.error.code === 'self', 'nobody resets their own password here (they use Change password)');
  ok((await http('POST', `/staff/${made.body.id}/reset-password`, { token: b, body: { sendEmail: false } })).status === 404, 'another restaurant cannot reset our staff');
  ok((await http('POST', '/staff', { token: owner, body: { email: `x-${run}@e2e.test`, fullName: 'X', role: 'chef', branchIds: [branchId], access: 'magic' } })).status === 400,
    'only invite or password');
}

// ------------------------------------------------------------------ QR orders only at the restaurant
{
  const here = { lat: 31.5204, lng: 74.3587 };
  const near = { lat: 31.5208, lng: 74.3590, accuracy: 25 };
  const far = { lat: 31.5474, lng: 74.3587, accuracy: 15 };
  ok((await http('POST', `/branches/${branchId}/tables`, { token: owner, body: { areaId: area.body.id, label: 'L1', seats: 2 } })).status === 201, 'a table for the location checks');
  const lqr = (await http('GET', `/branches/${branchId}/floor`, { token: owner })).body.tables.find((t) => t.label === 'L1').qrToken;
  const loc0 = await http('GET', `/branches/${branchId}/location`, { token: owner });
  ok(loc0.status === 200 && loc0.body.mode === 'off' && loc0.body.radiusM === 150, 'off by default');
  ok((await http('PUT', `/branches/${branchId}/location`, { token: owner, body: { version: loc0.body.version, mode: 'confirm', lat: null, lng: null, radiusM: 150 } })).body.error?.code === 'location_missing',
    'cannot switch it on without the restaurant\'s location');
  ok((await http('PUT', `/branches/${branchId}/location`, { token: chef, body: { version: loc0.body.version, mode: 'off', lat: null, lng: null, radiusM: 150 } })).status === 403, 'a chef cannot change it');
  ok((await http('GET', `/branches/${branchId}/location`, { token: b })).status === 404, 'another restaurant cannot see it');
  const on = await http('PUT', `/branches/${branchId}/location`, { token: owner, body: { version: loc0.body.version, mode: 'confirm', ...here, radiusM: 150 } });
  ok(on.status === 200, 'owner sets the restaurant\'s location and switches the check on');
  ok((await http('GET', `/public/qr/${lqr}`)).body.locationCheck === 'confirm', 'the QR page knows to ask for the location');

  const away = await http('POST', '/public/sessions', { body: { qrToken: lqr, position: far } });
  ok(away.status === 403 && away.body.error.code === 'not_at_restaurant' && /3(\.\d)? km/.test(away.body.error.message), 'a phone 3 km away is refused', away.body);
  ok(!(await http('GET', `/branches/${branchId}/floor`, { token: owner })).body.tables.find((t) => t.label === 'L1').session, 'and the table does not open');

  const blind = await http('POST', '/public/sessions', { body: { qrToken: lqr, position: null } });
  ok(blind.status === 201 && blind.body.location === 'unknown', 'a phone without a location may join');
  const bg = blind.body.guestToken;
  const lineL = [{ menuItemId: item.body.id, variantId: full.id, quantity: 1 }];
  const held = await http('POST', '/public/orders', { guest: bg, headers: { 'Idempotency-Key': randomUUID() }, body: { items: lineL } });
  ok(held.status === 201 && held.body.status === 'awaiting_confirmation', 'its order waits for a waiter');
  ok((await http('GET', '/public/session', { guest: bg })).body.location?.waits === true, 'and the app is told why');
  ok((await http('POST', '/public/location', { guest: bg, body: far })).body.error?.code === 'not_at_restaurant', 'sharing a far location later is refused');
  const shared = await http('POST', '/public/location', { guest: bg, body: near });
  ok(shared.status === 200 && shared.body.location === 'inside', 'sharing a location at the restaurant is accepted');
  const direct = await http('POST', '/public/orders', { guest: bg, headers: { 'Idempotency-Key': randomUUID() }, body: { items: lineL } });
  ok(direct.body.status === 'pending', 'then its orders go straight to the kitchen');

  const v1 = (await http('GET', `/branches/${branchId}/location`, { token: owner })).body.version;
  await http('PUT', `/branches/${branchId}/location`, { token: owner, body: { version: v1, mode: 'strict', ...here, radiusM: 150 } });
  const refused = await http('POST', '/public/sessions', { body: { qrToken: lqr } });
  ok(refused.status === 403 && refused.body.error.code === 'location_needed', 'strict: no location, no table');
  const inside = await http('POST', '/public/sessions', { body: { qrToken: lqr, position: near } });
  ok(inside.status === 201 && inside.body.location === 'inside', 'strict: a phone at the restaurant joins');
  ok((await http('POST', '/public/sessions', { body: { qrToken: lqr, position: { lat: 1, lng: 2, accuracy: -5 } } })).status === 400, 'a malformed position is rejected');

  const v2 = (await http('GET', `/branches/${branchId}/location`, { token: owner })).body.version;
  ok((await http('PUT', `/branches/${branchId}/location`, { token: owner, body: { version: v2, mode: 'off', ...here, radiusM: 150 } })).status === 200, 'switched off again for the rest of this run');
}

// ------------------------------------------------------------------ kitchen voice
{
  const v0 = (await http('GET', `/branches/${branchId}/kitchen-voice`, { token: chef })).body;
  ok(v0.enabled === true && v0.version === 0 && v0.template.includes('{table}'), 'kitchen screens get the default spoken message');
  ok((await http('PUT', `/branches/${branchId}/kitchen-voice`, { token: chef, body: { ...v0, template: 'x {order}' } })).status === 403, 'a chef cannot change the message');
  ok((await http('PUT', `/branches/${branchId}/kitchen-voice`, { token: owner, body: { ...v0, template: 'Hi {secret}' } })).status === 400, 'unknown placeholders are refused');
  const v1 = await http('PUT', `/branches/${branchId}/kitchen-voice`, { token: owner, body: { ...v0, template: 'Naya order {order}, table {table}. {items}.', lang: 'ur-PK', rate: 0.9 } });
  ok(v1.status === 200 && v1.body.lang === 'ur-PK' && v1.body.version === 1, 'manager sets a custom spoken message');
  ok((await http('GET', `/branches/${branchId}/kitchen-voice`, { token: b })).status === 404, 'tenant B cannot read tenant A kitchen voice');
  ok(v1.body.guest?.ready.includes('shortly'), 'guest phone messages have friendly defaults');
  const gv = await http('PUT', `/branches/${branchId}/guest-voice`, { token: owner, body: {
    version: v1.body.version, enabled: true, placed: 'Shukriya! Order {order} kitchen bhej diya.', ready: 'Order {order} aa raha hai.', lang: 'en-IN' } });
  ok(gv.status === 200 && gv.body.guest.lang === 'en-IN' && gv.body.lang === 'ur-PK', 'guest voice saved without touching the kitchen voice');
  ok((await http('PUT', `/branches/${branchId}/guest-voice`, { token: owner, body: { ...gv.body.guest, version: gv.body.version, placed: 'Hi {items}' } })).status === 400,
     'guest messages only take guest placeholders');
  const tbl = (await http('GET', `/branches/${branchId}/floor`, { token: owner })).body.tables.find((t) => !t.session && !t.linkedTo);
  const gg = (await http('POST', '/public/sessions', { body: { qrToken: tbl.qrToken } })).body.guestToken;
  ok((await http('GET', '/public/session', { guest: gg })).body.voice?.placed.startsWith('Shukriya'), 'the guest phone receives the restaurant\'s messages');
}

// ------------------------------------------------------------------ WhatsApp notifications (developer provider)
{
  const wa0 = (await http('GET', '/whatsapp-settings', { token: owner })).body;
  ok(wa0.configured === false && wa0.templateVariables.receipt.vars.length === 4, 'WhatsApp starts switched off, with template variables listed');
  ok((await http('GET', '/whatsapp-settings', { token: chef })).status === 403, 'a chef cannot see WhatsApp settings');
  const waOn = await http('PUT', '/whatsapp-settings', { token: owner, body: {
    version: 0, provider: 'dev', enabled: true, defaultCountryCode: '92', templateLanguage: 'en',
    sendOrderUpdates: true, sendReceipts: true, sendReservations: true, templates: {} } });
  ok(waOn.status === 200 && waOn.body.enabled === true, 'WhatsApp switched on (developer preview)', waOn.body);
  const metaNoToken = await http('PUT', '/whatsapp-settings', { token: owner, body: { ...waOn.body, provider: 'meta', senderId: '106540352242922', enabled: true } });
  ok(metaNoToken.status === 422, 'Meta cannot be switched on without an access token');
  const metaSaved = await http('PUT', '/whatsapp-settings', { token: owner, body: {
    ...waOn.body, provider: 'meta', senderId: '106540352242922', enabled: false, secret: 'EAAG-super-secret-token-1234' } });
  ok(metaSaved.status === 200 && metaSaved.body.secretHint === '1234' && !JSON.stringify(metaSaved.body).includes('super-secret'), 'the token is stored encrypted and never returned');
  const back = await http('PUT', '/whatsapp-settings', { token: owner, body: { ...metaSaved.body, provider: 'dev', enabled: true } });
  ok(back.status === 200 && back.body.provider === 'dev', 'back to the developer preview');
  const test = await http('POST', '/whatsapp-settings/test', { token: owner, body: { phone: '+923001112233' } });
  ok(test.status === 200 && test.body.ok === true, 'test message logged');

  const tables = (await http('GET', `/branches/${branchId}/floor`, { token: owner })).body.tables;
  const freeQr = tables.find((t) => !t.session && !t.linkedTo).qrToken;
  const g = (await http('POST', '/public/sessions', { body: { qrToken: freeQr } })).body.guestToken;
  const offer = (await http('GET', '/public/session', { guest: g })).body.whatsapp;
  ok(offer.enabled === true && offer.phoneHint === null, 'guests are offered WhatsApp updates (off until they agree)');
  ok((await http('POST', '/public/whatsapp', { guest: g, body: { phone: '+923001112233', consent: false, wording: 'I agree to receive order updates on WhatsApp.' } })).status === 400, 'opt-in needs the consent box ticked');
  const optin = await http('POST', '/public/whatsapp', { guest: g, body: { phone: '+923001112233', consent: true, wording: 'I agree to receive order updates and my receipt from E2E Bistro on WhatsApp for this visit.' } });
  ok(optin.status === 200 && optin.body.phoneHint === '…2233', 'guest opts in to WhatsApp updates');
  const placed = await http('POST', '/public/orders', { guest: g, headers: { 'Idempotency-Key': randomUUID() },
    body: { items: [{ menuItemId: item.body.id, variantId: full.id, quantity: 1 }] } });
  ok(placed.status === 201, 'opted-in guest orders');
  let log = [];
  for (let i = 0; i < 20 && !log.some((m) => m.kind === 'order_confirmed' && m.status === 'sent'); i++) {
    await new Promise((r) => setTimeout(r, 500));
    log = (await http('GET', '/whatsapp-messages', { token: owner })).body.items;
  }
  ok(log.some((m) => m.kind === 'order_confirmed' && m.status === 'sent' && m.to === '…2233'), 'order confirmation delivered by the background sender', log);
  ok(!JSON.stringify(log).includes('3001112233'), 'the message log never shows full numbers');

  const at = new Date(Date.now() + 26 * 3600e3).toISOString();
  const bk = await http('POST', `/branches/${branchId}/reservations`, { token: owner,
    body: { guestName: 'Hina', guestPhone: '0300 4445566', partySize: 2, startsAt: at, whatsappConsent: true, whatsappPhone: '+923004445566' } });
  ok(bk.status === 201 && bk.body.whatsapp === true, 'booking with the guest\'s WhatsApp consent');
  const bk2 = await http('POST', `/branches/${branchId}/reservations`, { token: owner,
    body: { guestName: 'No', guestPhone: '0300 4445567', partySize: 2, startsAt: at } });
  ok(bk2.status === 201 && bk2.body.whatsapp === false, 'booking without consent sends nothing');
  log = (await http('GET', '/whatsapp-messages', { token: owner })).body.items;
  ok(log.filter((m) => m.kind === 'reservation_confirmed').length === 1, 'exactly one booking confirmation queued', log);

  const out = await http('DELETE', '/public/whatsapp', { guest: g });
  ok(out.status === 200 && out.body.phoneHint === null, 'guest turns WhatsApp updates off');
  ok((await http('POST', '/public/whatsapp/stop', { body: { token: '0'.repeat(64) } })).status === 404, 'unknown stop links are rejected');
  ok((await http('GET', '/whatsapp-messages', { token: b })).body.items.length === 0, 'tenant B sees none of tenant A\'s messages');
}

// ------------------------------------------------------------------ service staff: shifts, assignment, routed calls
{
  const join = async (email, name, maxTables) => {
    const iv = await http('POST', '/staff', { token: owner, body: { email, fullName: name, role: 'waiter', branchIds: [branchId], maxTables } });
    const tok = new URL(iv.body.inviteUrl).searchParams.get('token');
    return { id: iv.body.id, token: (await http('POST', '/auth/invites/accept', { body: { token: tok, password: 'waiter-password-123' } })).body.accessToken };
  };
  const ali = await join(`ali-${run}@e2e.test`, 'Ali Raza', 1);
  const sara = await join(`sara-${run}@e2e.test`, 'Sara Khan', undefined);
  const staffList = (await http('GET', '/staff', { token: owner })).body.items;
  ok(staffList.find((x) => x.id === ali.id)?.capacity === 1 && staffList.find((x) => x.id === sara.id)?.capacity === 4,
     'waiter invited with a table limit (others get the default 4)');
  const sRow = staffList.find((x) => x.id === sara.id);
  const raised = await http('PUT', `/staff/${sara.id}`, { token: owner, body: {
    version: sRow.version, fullName: sRow.fullName, phone: null, role: 'waiter', branchIds: [branchId], status: 'active', maxTables: 10 } });
  ok(raised.status === 200 && (await http('GET', '/staff', { token: owner })).body.items.find((x) => x.id === sara.id).capacity === 10,
     'table limit changed from the staff editor');
  ok((await http('PUT', `/branches/${branchId}/assignment`, { token: owner, body: { mode: 'auto', escalateSeconds: 60 } })).status === 200, 'auto assignment on');
  const st = await http('POST', `/branches/${branchId}/shifts/start`, { token: ali.token });
  ok(st.status === 200 && st.body.onShift === true, 'waiter starts a shift');
  await http('POST', `/branches/${branchId}/shifts/start`, { token: sara.token });
  ok((await http('POST', `/branches/${branchId}/shifts/start-for`, { token: ali.token, body: { userId: sara.id } })).status === 403,
     'a waiter cannot start shifts for others');
  // Two new tables open: one each (Ali's limit is 1).
  for (const label of ['W1', 'W2']) await http('POST', `/branches/${branchId}/tables`, { token: owner, body: { areaId: area.body.id, label, seats: 2 } });
  const wfl = (await http('GET', `/branches/${branchId}/floor`, { token: owner })).body;
  const w1 = wfl.tables.find((t) => t.label === 'W1');
  const w2 = wfl.tables.find((t) => t.label === 'W2');
  const g1 = (await http('POST', '/public/sessions', { body: { qrToken: w1.qrToken } })).body.guestToken;
  const g2 = (await http('POST', '/public/sessions', { body: { qrToken: w2.qrToken } })).body.guestToken;
  const after = (await http('GET', `/branches/${branchId}/floor`, { token: owner })).body.tables;
  const who = (l) => after.find((t) => t.label === l).session?.waiterId;
  const aliTables = after.filter((t) => t.session?.waiterId === ali.id).length;
  ok(aliTables === 1 && [who('W1'), who('W2')].every((w) => w === ali.id || w === sara.id),
     'new tables shared out automatically, never above a waiter\'s limit');
  // Call from a table Sara serves (Ali, limit 1, may be busy with an older table).
  const saraLabel = who('W1') === sara.id ? 'W1' : 'W2';
  const aliGuest = saraLabel === 'W1' ? g1 : g2;
  const call = await http('POST', '/public/requests', { guest: aliGuest, body: { kind: 'waiter', note: 'Ready to order' } });
  ok(call.status === 201 || call.status === 200, 'guest calls their waiter with a reason');
  const aliReqs = (await http('GET', `/branches/${branchId}/requests`, { token: sara.token })).body.items;
  const mine = aliReqs.find((r) => r.kind === 'waiter' && r.mine);
  ok(mine && mine.note === 'Ready to order' && mine.escalated === false, 'the call is routed to that waiter');
  ok((await http('GET', '/public/session', { guest: aliGuest })).body.waiter?.name === 'Sara', 'guest sees their waiter\'s first name only');
  await http('POST', `/requests/${mine.id}/status`, { token: sara.token, body: { status: 'acknowledged' } });
  ok((await http('GET', '/public/session', { guest: aliGuest })).body.openRequests.find((r) => r.kind === 'waiter')?.comingName === 'Sara',
     'guest sees who is on the way');
  const board = (await http('GET', `/branches/${branchId}/service-board`, { token: owner })).body;
  ok(board.mode === 'auto' && board.staff.length >= 2 && board.canAssign === true, 'service board shows the team on shift');
  const aliTable = after.find((t) => t.session?.waiterId === ali.id);
  const ended = await http('POST', '/me/shift/end', { token: ali.token, body: { note: 'Break' } });
  ok(ended.status === 200 && ended.body.onShift === false, 'waiter ends the shift');
  const handed = (await http('GET', `/branches/${branchId}/floor`, { token: owner })).body.tables.find((t) => t.id === aliTable.id);
  ok(handed.session.waiterId === sara.id, 'their table is handed to someone on shift');
  ok((await http('POST', `/sessions/${handed.session.id}/assign`, { token: sara.token, body: { waiterId: ali.id } })).status === 403,
     'a waiter cannot give tables to others');
  ok((await http('POST', `/sessions/${handed.session.id}/assign`, { token: owner, body: { waiterId: ali.id } })).status === 204
     && (await http('GET', '/me/shift', { token: ali.token })).body.onShift === true,
     'giving a table to a waiter who is off shift starts their shift');
  await http('POST', '/me/shift/end', { token: ali.token, body: {} });
  const perf = await http('GET', `/reports/staff?branchId=${branchId}&from=${yesterday}&to=${tomorrow}`, { token: owner });
  ok(perf.status === 200 && perf.body.people.find((p) => p.userId === sara.id)?.answered === 1, 'performance report counts answered calls');
  ok((await http('GET', `/reports/staff?branchId=${branchId}&from=${yesterday}&to=${tomorrow}`, { token: sara.token })).status === 403,
     'waiters cannot see the performance report');
  const shifts = await http('GET', `/branches/${branchId}/shifts?from=${yesterday}&to=${tomorrow}`, { token: owner });
  ok(shifts.status === 200 && shifts.body.shifts.length >= 2, 'attendance lists the shifts');
  await http('POST', `/staff/${sara.id}/shift/end`, { token: owner, body: { note: 'Closing' } });
  ok((await http('GET', `/branches/${branchId}/service-board`, { token: b })).status === 404, 'tenant B cannot see tenant A service board');
  ok((await http('POST', `/sessions/${handed.session.id}/assign`, { token: b, body: { waiterId: null } })).status === 404, 'tenant B cannot assign tenant A tables');
}

// ------------------------------------------------------------------ payroll
{
  const me = (await http('GET', '/me', { token: chef })).body;
  const chefId = me.user?.id ?? me.id;
  const period = today.slice(0, 7);
  ok((await http('GET', `/branches/${branchId}/payroll?period=${period}`, { token: chef })).status === 403, 'a chef cannot see payroll');
  const set = await http('PUT', `/staff/${chefId}/pay`, { token: owner, body: { branchId, payType: 'monthly', rate: '60000' } });
  ok(set.status === 200 && set.body.version === 1, 'monthly salary set for the chef');
  const adv = await http('POST', '/pay-adjustments', { token: owner, headers: { 'Idempotency-Key': randomUUID() },
    body: { userId: chefId, period, kind: 'advance', amount: '10000', note: 'Family', method: 'cash' } });
  ok(adv.status === 201, 'salary advance given');
  await http('POST', '/pay-adjustments', { token: owner, headers: { 'Idempotency-Key': randomUUID() },
    body: { userId: chefId, period, kind: 'bonus', amount: '2500', note: 'Great month' } });
  const draft = (await http('GET', `/branches/${branchId}/payroll?period=${period}`, { token: owner })).body;
  const row = draft.people.find((p) => p.userId === chefId);
  ok(draft.status === 'draft' && row?.gross === '62500.00' && row?.net === '52500.00', 'pay sheet: salary + bonus − advance', row);
  const approved = await http('POST', `/branches/${branchId}/payroll/approve`, { token: owner, body: { period } });
  ok(approved.status === 200 && approved.body.status === 'approved', 'month approved');
  ok((await http('POST', '/pay-adjustments', { token: owner, headers: { 'Idempotency-Key': randomUUID() },
    body: { userId: chefId, period, kind: 'bonus', amount: '1' } })).body.error?.code === 'payroll_locked', 'approved month is locked');
  const paid = await http('POST', `/pay-runs/${approved.body.run.id}/pay`, { token: owner, body: { version: approved.body.run.version, method: 'bank' } });
  ok(paid.status === 200 && paid.body.status === 'paid', 'salaries paid');
  const slipId = paid.body.people.find((p) => p.userId === chefId).slipId;
  const slip = await http('GET', `/payslips/${slipId}`, { token: owner });
  ok(slip.status === 200 && slip.body.net === '52500.00' && slip.body.detail.adjustments.length === 2, 'payslip ready to print');
  const xr = (await http('GET', `/expense-report?branchId=${branchId}&from=${yesterday}&to=${tomorrow}`, { token: owner })).body;
  ok(Number(xr.byCategory.find((c) => c.name === 'Salaries')?.amount) >= 62500, 'advance and salary appear in the expense report');
  ok((await http('GET', `/payslips/${slipId}`, { token: b })).status === 404, 'tenant B cannot read tenant A payslips');

  // Leave and "My pay" (next month: this month's payroll is already paid and locked).
  const [y, mo] = period.split('-').map(Number);
  const next = new Date(Date.UTC(y, mo, 1)).toISOString().slice(0, 10);
  const ask = await http('POST', '/me/leave', { token: chef, body: { branchId, kind: 'paid', from: next, to: next, note: 'Doctor' } });
  ok(ask.status === 201 && ask.body.status === 'pending', 'staff member asks for leave');
  ok((await http('POST', '/me/leave', { token: chef, body: { branchId, kind: 'sick', from: next, to: next } })).body.error?.code === 'overlap',
     'overlapping leave is refused');
  ok((await http('GET', `/branches/${branchId}/leave`, { token: chef })).status === 403, 'staff cannot see everyone\'s leave');
  const waiting = (await http('GET', `/branches/${branchId}/leave`, { token: owner })).body.pending;
  ok(waiting.some((l) => l.id === ask.body.id), 'manager sees the request');
  const ok1 = await http('POST', `/leave/${ask.body.id}/decide`, { token: owner, body: { version: ask.body.version, approve: true } });
  ok(ok1.status === 200 && ok1.body.status === 'approved', 'manager approves the leave');
  const mine = (await http('GET', '/me/pay', { token: chef })).body;
  ok(mine.leave[0]?.status === 'approved' && mine.payslips.some((p) => p.slipId === slipId), 'staff see their leave and payslips');
  ok((await http('GET', `/me/payslips/${slipId}`, { token: chef })).body.net === '52500.00', 'staff open their own payslip');
  ok((await http('GET', `/me/payslips/${slipId}`, { token: b })).status === 404, 'nobody else can open it');
  ok((await http('PUT', `/staff/${chefId}/pay`, { token: chef, body: { branchId, payType: 'monthly', rate: '1' } })).status === 403,
     'staff cannot change pay');

  // My dashboard and messages from the owner.
  const sentMsg = await http('POST', `/branches/${branchId}/messages`, { token: owner, body: { toUserId: null, body: 'Team meeting at 4pm' } });
  ok(sentMsg.status === 201, 'owner sends a message to everyone');
  ok((await http('POST', `/branches/${branchId}/messages`, { token: chef, body: { toUserId: null, body: 'hi' } })).status === 403, 'staff cannot send team messages');
  const dash = await http('GET', `/me/dashboard?branchId=${branchId}`, { token: chef });
  ok(dash.status === 200 && dash.body.messages.some((m) => m.id === sentMsg.body.id && !m.read) && Array.isArray(dash.body.daily),
     'staff dashboard shows their numbers and the new message');
  ok((await http('POST', '/me/messages/read', { token: chef, body: { ids: [sentMsg.body.id] } })).status === 204, 'staff marks the message read');
  const sentList = (await http('GET', `/branches/${branchId}/messages`, { token: owner })).body;
  ok(sentList.find((m) => m.id === sentMsg.body.id)?.readBy.includes('Chef'), 'owner sees who read it');
  ok((await http('GET', `/me/dashboard?branchId=${branchId}`, { token: b })).status === 404, 'tenant B cannot open a tenant A dashboard');
}

// ------------------------------------------------------------------ games while waiting
{
  const gt = await http('POST', `/branches/${branchId}/tables`, { token: owner, body: { areaId: area.body.id, label: 'G1', seats: 6, games: true } });
  ok(gt.status === 201, 'table created with games allowed');
  let gfl = (await http('GET', `/branches/${branchId}/floor`, { token: owner })).body;
  const g1 = gfl.tables.find((t) => t.label === 'G1');
  ok(g1.gamesAllowed === true && gfl.tables.find((t) => t.label === 'T1').gamesAllowed === false, 'games are a per-table switch');
  const gg = (await http('POST', '/public/sessions', { body: { qrToken: g1.qrToken } })).body.guestToken;
  ok((await http('GET', '/public/session', { guest: gg })).body.gamesAllowed === true, 'guest at a games table is offered games');
  ok((await http('POST', `/branches/${branchId}/tables/games`, { token: chef, body: { allowed: true } })).status === 403, 'a chef cannot switch games');
  const off = await http('POST', `/branches/${branchId}/tables/games`, { token: owner, body: { allowed: false } });
  ok(off.status === 200 && off.body.changed >= 1, 'games turned off for every table');
  ok((await http('GET', '/public/session', { guest: gg })).body.gamesAllowed === false, 'guest no longer offered games');
  ok((await http('POST', `/branches/${branchId}/tables/games`, { token: b, body: { allowed: true } })).status === 404, 'tenant B cannot switch tenant A games');
}

// ------------------------------------------------------------------ split bills
{
  const st = await http('POST', `/branches/${branchId}/tables`, { token: owner, body: { areaId: area.body.id, label: 'S1', seats: 6, splitBill: true } });
  ok(st.status === 201, 'table created with split bills allowed');
  const sfl = (await http('GET', `/branches/${branchId}/floor`, { token: owner })).body;
  const s1 = sfl.tables.find((t) => t.label === 'S1');
  ok(s1.splitBillAllowed === true && sfl.tables.find((t) => t.label === 'T1').splitBillAllowed === false, 'split is a per-table switch');
  const p1 = (await http('POST', '/public/sessions', { body: { qrToken: s1.qrToken } })).body.guestToken;
  const p2 = (await http('POST', '/public/sessions', { body: { qrToken: s1.qrToken } })).body.guestToken;
  const line = (q) => ({ items: [{ menuItemId: item.body.id, variantId: full.id, quantity: q }] });
  const o1 = await http('POST', '/public/orders', { guest: p1, headers: { 'Idempotency-Key': randomUUID() }, body: line(2) });
  await http('POST', '/public/orders', { guest: p2, headers: { 'Idempotency-Key': randomUUID() }, body: line(1) });
  ok((await http('GET', '/public/session', { guest: p1 })).body.split?.allowed === true, 'guests at a split table are offered the split');
  ok((await http('POST', '/public/bill-request', { guest: p1, body: { split: { mode: 'equal', parts: 1 } } })).status === 400, 'a split needs 2 or more people');
  ok((await http('POST', '/public/bill-request', { guest: p1, body: { split: { mode: 'by_guest' } } })).status === 201, 'guest asks for the bill, each paying their own');
  const sess = (await http('GET', `/branches/${branchId}/cashier`, { token: owner })).body.items.find((q) => q.tableLabel === 'S1');
  for (const oid of [o1.body.orderId]) {
    const doc = (await http('GET', `/orders/${oid}`, { token: owner })).body;
    for (const it of doc.items) await http('POST', `/order-items/${it.id}/status`, { token: owner, body: { status: 'ready' } });
  }
  const sb = await http('POST', `/sessions/${sess.sessionId}/bill`, { token: owner });
  const total = Number(sb.body.total);
  ok(sb.body.splitMode === 'by_guest' && sb.body.parts.length === 2 && Math.abs(sb.body.parts.reduce((a, p) => a + Number(p.amount), 0) - total) < 0.001,
     'the bill follows the guests\' wish and the parts add up exactly', sb.body.parts);
  const mine = (await http('GET', '/public/session', { guest: p2 })).body.bill.parts.find((p) => p.mine);
  ok(mine?.label === 'Phone 2' && Number(mine.amount) < Number(sb.body.parts[0].amount), 'each phone sees its own share');
  const eq = await http('POST', `/bills/${sb.body.id}/split`, { token: owner, body: { mode: 'equal', parts: 3 } });
  ok(eq.status === 200 && eq.body.parts.length === 3, 'cashier re-splits equally between 3');
  ok((await http('POST', `/bills/${sb.body.id}/split`, { token: owner, body: { mode: 'custom', amounts: ['1', '2'] } })).status === 400, 'custom amounts must add up to the total');
  const pay1 = await http('POST', `/bill-parts/${eq.body.parts[0].id}/payments`, { token: owner, headers: { 'Idempotency-Key': randomUUID() }, body: { tendered: '5000' } });
  ok(pay1.status === 201 && pay1.body.bill.parts[0].status === 'paid' && pay1.body.bill.status === 'open', 'person 1 pays their share');
  ok((await http('POST', `/bills/${sb.body.id}/split`, { token: owner, body: { mode: 'none' } })).status === 422, 'the split is locked once money is taken');
  for (const part of pay1.body.bill.parts.slice(1)) {
    await http('POST', `/bill-parts/${part.id}/payments`, { token: owner, headers: { 'Idempotency-Key': randomUUID() }, body: { tendered: '5000' } });
  }
  ok((await http('GET', `/bills/${sb.body.id}`, { token: owner })).body.status === 'paid', 'bill paid once every share is paid');
  ok((await http('POST', `/bills/${sb.body.id}/split`, { token: b, body: { mode: 'none' } })).status === 404, 'tenant B cannot touch tenant A split bills');
}

// ------------------------------------------------------------------ online payment (scan to pay)
{
  const wallet = await http('POST', '/money-accounts', { token: owner, body: { name: `JazzCash ${run}`, kind: 'wallet', number: '0300-1234567', openingDate: yesterday } });
  const qfd = new FormData();
  qfd.append('file', new Blob([png], { type: 'image/png' }), 'qr.png');
  const qrUp = await http('POST', '/media?purpose=qr', { token: owner, raw: qfd });
  ok(qrUp.status === 201 && /\.webp$/.test(qrUp.body.url), 'a payment QR picture uploads');
  const optBody = { label: 'JazzCash', accountId: wallet.body.id, accountTitle: 'E2E Bistro', accountNumber: '0300-1234567', qrUrl: qrUp.body.url };
  ok((await http('POST', '/pay-options', { token: chef, body: optBody })).status === 403, 'only owners set up ways to pay');
  ok((await http('POST', '/pay-options', { token: owner, body: { ...optBody, qrUrl: 'https://evil.example/qr.png' } })).status === 400, 'the QR must be the restaurant\'s own upload');
  const opt = await http('POST', '/pay-options', { token: owner, body: optBody });
  ok(opt.status === 201 && opt.body.accountKind === 'wallet' && opt.body.accountName === `JazzCash ${run}`, 'owner adds JazzCash as a way to pay');
  ok((await http('GET', '/pay-options', { token: b })).body.length === 0, 'another restaurant does not see it');

  const ot = await http('POST', `/branches/${branchId}/tables`, { token: owner, body: { areaId: area.body.id, label: 'Q1', seats: 2, onlinePay: true } });
  const q1 = (await http('GET', `/branches/${branchId}/floor`, { token: owner })).body.tables.find((t) => t.label === 'Q1');
  ok(ot.status === 201 && q1.onlinePayAllowed === true, 'a table can offer paying online');
  const g = (await http('POST', '/public/sessions', { body: { qrToken: q1.qrToken } })).body.guestToken;
  const qo = await http('POST', '/public/orders', { guest: g, headers: { 'Idempotency-Key': randomUUID() }, body: { items: [{ menuItemId: item.body.id, variantId: full.id, quantity: 1 }] } });
  let gs = (await http('GET', '/public/session', { guest: g })).body;
  ok(gs.onlinePay?.allowed && gs.onlinePay.options[0].qrUrl === qrUp.body.url && gs.onlinePay.options[0].accountNumber === '0300-1234567',
    'the guest sees the QR and the number');
  ok((await http('POST', '/public/pay-claims', { guest: g, body: { optionId: opt.body.id } })).body.error?.code === 'no_bill', 'nothing to pay online before the bill');
  for (const it of (await http('GET', `/orders/${qo.body.orderId}`, { token: owner })).body.items) {
    await http('POST', `/order-items/${it.id}/status`, { token: owner, body: { status: 'ready' } });
  }
  const qs = (await http('GET', `/branches/${branchId}/cashier`, { token: owner })).body.items.find((x) => x.tableLabel === 'Q1');
  const qb = await http('POST', `/sessions/${qs.sessionId}/bill`, { token: owner });
  const claim = await http('POST', '/public/pay-claims', { guest: g, body: { optionId: opt.body.id, reference: 'TX-E2E-1', amount: '1' } });
  ok(claim.status === 201 && claim.body.status === 'pending' && claim.body.amount === qb.body.total, 'the guest says "I\'ve paid": for exactly what is due, not a typed amount');
  ok((await http('POST', '/public/pay-claims', { guest: g, body: { optionId: opt.body.id } })).status === 409, 'one payment is checked at a time');
  ok((await http('GET', `/branches/${branchId}/payment-claims`, { token: chef })).status === 403, 'the kitchen cannot see payments to check');
  const claims = (await http('GET', `/branches/${branchId}/payment-claims`, { token: owner })).body;
  ok(claims.length === 1 && claims[0].tableLabel === 'Q1' && claims[0].reference === 'TX-E2E-1' && claims[0].accountName === `JazzCash ${run}`, 'the cashier sees it, with the transaction ID');
  ok((await http('POST', `/payment-claims/${claim.body.id}/reject`, { token: owner, body: { reason: 'no' } })).status === 400, 'turning it down needs a reason');
  ok((await http('POST', `/payment-claims/${claim.body.id}/reject`, { token: owner, body: { reason: 'Nothing has arrived yet' } })).status === 204, 'cashier: not received');
  gs = (await http('GET', '/public/session', { guest: g })).body;
  ok(gs.onlinePay.claims[0].status === 'rejected' && gs.onlinePay.claims[0].rejectReason === 'Nothing has arrived yet' && gs.bill.status === 'open',
    'the guest sees why, and the bill is still open');
  const c2 = await http('POST', '/public/pay-claims', { guest: g, body: { optionId: opt.body.id, reference: 'TX-E2E-2' } });
  ok((await http('POST', `/payment-claims/${c2.body.id}/confirm`, { token: b })).status === 404, 'another restaurant cannot confirm it');
  const conf = await http('POST', `/payment-claims/${c2.body.id}/confirm`, { token: owner });
  ok(conf.status === 200 && conf.body.bill.status === 'paid' && conf.body.bill.payments.at(-1).method === 'wallet' && conf.body.bill.payments.at(-1).account === `JazzCash ${run}`,
    'cashier: received — an ordinary wallet payment into JazzCash, bill paid');
  ok((await http('POST', `/payment-claims/${c2.body.id}/confirm`, { token: owner })).status === 409, 'it cannot be confirmed twice');
  gs = (await http('GET', '/public/session', { guest: g })).body;
  ok(gs.bill.status === 'paid' && gs.onlinePay.claims[0].status === 'confirmed', 'the guest sees it paid');
  const bal = (await http('GET', '/money-accounts', { token: owner })).body.find((x) => x.id === wallet.body.id)?.balance;
  ok(bal === qb.body.total, `the money shows in the JazzCash balance (${bal})`);
}

// ------------------------------------------------------------------ platform & suspension
if (process.env.PLATFORM_MFA_KEY) {
  const out = execFileSync(process.execPath, [join(root, 'tools/platform/create-admin.mjs'), '--email', `ops-${run}@e2e.test`, '--name', 'Ops'], { encoding: 'utf8' });
  const password = /Password \(shown once\):\s+(\S+)/.exec(out)[1];
  ok((await http('POST', '/platform/auth/login', { body: { email: `ops-${run}@e2e.test`, password: `${password}x` } })).status === 401, 'platform login rejects a wrong password');
  const pl = await http('POST', '/platform/auth/login', { body: { email: `ops-${run}@e2e.test`, password } });
  ok(pl.status === 200, 'platform admin signs in with email + password');
  let pt = pl.body.accessToken;
  ok((await http('GET', '/me', { token: pt })).status === 401, 'platform token is not a staff token');
  ok((await http('GET', '/platform/overview', { token: owner })).status === 401, 'staff token is not a platform token');
  // ---- change own password: needs the current one, ends other sessions
  const opsEmail = `ops-${run}@e2e.test`;
  const newPassword = `changed-${randomUUID()}`;
  const change = (token, body) => http('POST', '/platform/me/password', { token, body });
  ok((await change(owner, { currentPassword: password, newPassword })).status === 401, 'staff cannot change a platform password');
  ok((await change(pt, { currentPassword: 'not-it', newPassword })).body.error?.code === 'wrong_password', 'platform password change needs the current password');
  ok((await change(pt, { currentPassword: password, newPassword: 'short' })).status === 400, 'platform password must be long enough');
  const changed = await change(pt, { currentPassword: password, newPassword });
  ok(changed.status === 200 && !!changed.body.accessToken, 'platform admin changes their own password');
  const beforeChange = pt;
  pt = changed.body.accessToken;
  ok((await http('GET', '/platform/overview', { token: beforeChange })).body.error?.code === 'session_ended', 'a password change ends the old platform sign-in at once');
  ok((await http('GET', '/platform/overview', { token: pt })).status === 200, '…and the new one works');
  ok((await http('POST', '/platform/auth/login', { body: { email: opsEmail, password } })).status === 401, 'old platform password no longer works');
  ok((await http('POST', '/platform/auth/login', { body: { email: opsEmail, password: newPassword } })).status === 200, 'new platform password works');

  // ---- platform sign-out ends that sign-in at once (also tokens issued before a refresh); other computers stay in
  {
    const cookieOf = (r) => /dc_prt=[^;]+/.exec(r.headers.get('set-cookie') ?? '')?.[0] ?? '';
    const auth = (cookie) => ({ headers: { Origin: ORIGIN, 'X-Dinecore-Client': '1', Cookie: cookie } });
    const here = await http('POST', '/platform/auth/login', { body: { email: opsEmail, password: newPassword } });
    const there = await http('POST', '/platform/auth/login', { body: { email: opsEmail, password: newPassword } });
    const renewed = await http('POST', '/platform/auth/refresh', auth(cookieOf(here)));
    ok(renewed.status === 200 && (await http('GET', '/platform/overview', { token: here.body.accessToken })).status === 200,
      'a platform refresh gives a new token; the earlier one keeps working until it expires');
    ok((await http('POST', '/platform/auth/refresh', { headers: { Origin: 'https://evil.example', 'X-Dinecore-Client': '1', Cookie: cookieOf(renewed) } })).status === 403,
      'platform refresh refuses other sites');
    await http('POST', '/platform/auth/logout', auth(cookieOf(renewed)));
    const after = await http('GET', '/platform/overview', { token: here.body.accessToken });
    ok(after.status === 401 && after.body.error.code === 'session_ended', 'a signed-out platform token stops at once');
    ok((await http('GET', '/platform/overview', { token: renewed.body.accessToken })).status === 401, '…the refreshed one too');
    ok((await http('POST', '/platform/auth/refresh', auth(cookieOf(renewed)))).status === 401, '…and its cookie cannot sign back in');
    ok((await http('GET', '/platform/overview', { token: there.body.accessToken })).status === 200, 'signing out here leaves the admin\'s other computer signed in');
    // A stolen copy of a cookie that was already rotated, while its sign-in is still open: every session ends.
    const live = await http('POST', '/platform/auth/refresh', auth(cookieOf(there)));
    ok(live.status === 200, 'the other computer refreshes normally');
    ok((await http('POST', '/platform/auth/refresh', auth(cookieOf(there)))).status === 401, 'replaying its old cookie is refused…');
    ok((await http('GET', '/platform/overview', { token: live.body.accessToken })).status === 401, '…and ends that sign-in too (someone else had a copy)');
    ok((await http('GET', '/platform/overview', { token: pt })).status === 401, '…and every other sign-in of that admin');
    pt = (await http('POST', '/platform/auth/login', { body: { email: opsEmail, password: newPassword } })).body.accessToken;
  }
  const list = await http('GET', `/platform/tenants?search=${encodeURIComponent(`E2E Bistro ${run}`)}`, { token: pt });
  const tenantId = list.body.items[0].id;

  // ---- the restaurant's look: chosen here, worn everywhere
  {
    const look = (body, token = pt) => http('PUT', `/platform/tenants/${tenantId}/theme`, { token, body });
    ok((await look({ theme: 'neon' })).status === 400, 'a theme that does not exist is refused');
    ok((await look({ theme: 'ocean', brandColor: 'blue' })).status === 400, 'an accent colour must be a colour');
    ok((await look({ theme: 'ocean', brandColor: '#3366ff' })).status === 204, 'the platform admin sets Ocean with an accent colour');
    ok((await http('GET', `/platform/tenants/${tenantId}`, { token: pt })).body.theme === 'ocean', 'the restaurant\'s page shows it');
    const mine = (await http('GET', '/tenant', { token: owner })).body;
    ok(mine.theme === 'ocean' && mine.brand_color === '#3366ff', 'the staff app wears it');
    const q2 = (await http('GET', `/public/qr/${qrToken}`)).body;
    ok(q2.theme === 'ocean' && q2.brandColor === '#3366ff', 'the QR page wears it');
    const g2 = (await http('POST', '/public/sessions', { body: { qrToken } })).body.guestToken;
    ok((await http('GET', '/public/menu', { guest: g2 })).body.restaurant.theme === 'ocean', 'the guest menu wears it');
    ok((await http('GET', '/platform/audit?limit=5&offset=0', { token: pt })).body.items.some((x) => x.action === 'platform.tenant_theme'), 'the change is in the platform log');
  }

  // ---- SQL editor: reads, guarded writes, nothing else
  const sql = (path, text, extra = {}, token = pt) => http('POST', `/platform/sql/${path}`, { token, body: { sql: text, tenantId, ...extra } });
  ok((await sql('read', 'select 1', {}, owner)).status === 401, 'restaurant owners cannot use the SQL editor');
  const tables = (await http('GET', '/platform/sql/tables', { token: pt })).body.tables;
  ok(tables.length > 50 && !JSON.stringify(tables).includes('password_hash'), 'SQL editor lists the tables without secret columns');
  const own = await sql('read', 'select count(*), count(distinct tenant_id) from users;');
  ok(own.status === 200 && Number(own.body.rows[0][0]) > 0 && own.body.rows[0][1] === '1', 'SQL editor reads only the chosen restaurant', own.body);
  const everyone = await sql('read', 'select count(distinct tenant_id) from users', { tenantId: null });
  ok(Number(everyone.body.rows[0][0]) > 1, 'SQL editor can read all restaurants');
  ok((await sql('read', 'select 12.50::numeric as amount, null as nothing')).body.rows[0].join() === '12.50,', 'amounts arrive exactly, NULL stays NULL');
  for (const bad of ['drop table users', 'truncate users cascade', 'alter table users add x int', 'insert into users default values', 'select 1; drop table users', 'delete from users'])
    ok((await sql('read', bad)).body.error?.code === 'sql_refused' && (await sql('preview', bad)).body.error?.code === 'sql_refused', `SQL editor refuses: ${bad}`);
  for (const bad of ['delete from audit_logs where true', "update payments set status = 'x' where true", 'update users set tenant_id = id where true', 'delete from tenants where true'])
    ok((await sql('preview', bad)).body.error?.code === 'sql_error', `database refuses: ${bad}`);
  ok((await sql('read', 'select password_hash from users')).body.error?.code === 'sql_error', 'password hashes do not exist in the SQL editor');
  ok((await sql('read', "update users set full_name = 'x' where true")).body.error?.code === 'sql_refused', 'a write cannot skip the preview');
  const write = "update users set full_name = full_name || ' *' where role_code = 'owner'";
  const nameNow = async () => (await sql('read', "select full_name from users where role_code = 'owner'")).body.rows[0][0];
  const before = await nameNow();
  const preview = await sql('preview', write);
  ok(preview.body.rows === 1 && preview.body.sample[0].full_name === before && (await nameNow()) === before, 'preview shows the rows and changes nothing', preview.body);
  ok((await sql('execute', write, { expectedRows: 1, password: 'not-it' })).body.error?.code === 'wrong_password' && (await nameNow()) === before, 'a write needs the password');
  ok((await sql('execute', write, { expectedRows: 2, password: newPassword })).status === 409 && (await nameNow()) === before, 'a write stops when the row count changed');
  ok((await sql('execute', write, { expectedRows: 1, password: newPassword })).body.rows === 1 && (await nameNow()) === `${before} *`, 'confirmed write is applied');
  // TRUNCATE: same confirmation, chosen restaurant only, protected tables stay protected.
  const reviews = async (tenant = tenantId) => Number((await sql('read', 'select count(*) from reviews', { tenantId: tenant })).body.rows[0][0]);
  const [mine, all] = [await reviews(), await reviews(null)];
  const emptied = await sql('preview', 'TRUNCATE TABLE reviews');
  ok(mine > 0 && emptied.body.rows === mine && (await reviews()) === mine, 'TRUNCATE shows the rows first and changes nothing', emptied.body);
  ok((await sql('execute', 'truncate reviews', { expectedRows: mine, password: 'not-it' })).body.error?.code === 'wrong_password' && (await reviews()) === mine, 'TRUNCATE needs the password');
  ok((await sql('preview', 'truncate payments')).body.error?.code === 'sql_error', 'TRUNCATE cannot empty payments');
  ok((await sql('execute', 'truncate reviews', { expectedRows: mine, password: newPassword })).body.rows === mine && (await reviews()) === 0 && (await reviews(null)) === all - mine,
     'confirmed TRUNCATE empties the table for the chosen restaurant only');
  const kept = await sql('read', "select row_count, rows_before->0->>'full_name' from sql_changes where statement like 'update%' order by created_at desc limit 1", { tenantId: null });
  ok(kept.body.rows[0].join() === `1,${before}`, 'old values are kept');

  // ---- backups, one restaurant each
  const dl = (path, body, token = pt) => fetch(`${API}/platform/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  ok((await dl(`tenants/${tenantId}/backup-file`, { password: 'x' }, owner)).status === 401, 'restaurant owners cannot download backups');
  ok((await dl(`tenants/${tenantId}/backup-file`, { password: 'not-it' })).status === 400, 'a backup download needs the password');
  const fileRes = await dl(`tenants/${tenantId}/backup-file`, { password: newPassword });
  const backup = JSON.parse(gunzipSync(Buffer.from(await fileRes.arrayBuffer())).toString());
  ok(/filename="dinecore-.+\.json\.gz"/.test(fileRes.headers.get('content-disposition')) && backup.tenantId === tenantId && backup.tables.orders.length > 0, 'backup downloads as a file');
  ok(Object.values(backup.tables).flat().every((row) => !row.tenant_id || row.tenant_id === tenantId), 'a backup holds one restaurant only');
  ok(backup.version === 2 && Object.keys(backup.media ?? {}).includes(up.body.url.split('/').pop()), 'a fresh backup carries the restaurant\'s photos');
  const plan0 = (await http('GET', '/platform/backups', { token: pt })).body;
  ok(plan0.settings.enabled === false, 'automatic backups start switched off');
  for (let i = 0; i < 4; i++) await http('POST', `/platform/tenants/${tenantId}/backups`, { token: pt, body: {} });
  const stored = (await http('GET', '/platform/backups', { token: pt })).body.restaurants.find((x) => x.id === tenantId).backups;
  ok(stored.length === plan0.settings.keep, 'only the newest stored backups are kept', stored.length);
  ok((await dl(`backups/${stored[0].id}/file`, { password: newPassword })).status === 200, 'a stored backup downloads');
  ok((await http('PUT', '/platform/backups/settings', { token: pt, body: { enabled: true, everyHours: 1, keep: 3 } })).status === 400, 'backups cannot run more often than every 6 hours');

  // ---- photos and 3D models: usage against the plan, and a clean-up that deletes nothing in use
  const media0 = (await http('GET', `/platform/tenants/${tenantId}/media`, { token: pt })).body;
  ok(media0.limitMb >= 10 && media0.usage.files >= 1 && ['off', 'report', 'on'].includes(media0.settings.autoMode), 'a restaurant\'s photo storage shows against its plan', media0);
  ok((await http('GET', `/platform/tenants/${tenantId}/media`, { token: owner })).status === 401, 'restaurant owners cannot open the platform storage view');
  const check0 = (await http('POST', `/platform/tenants/${tenantId}/media/check`, { token: pt, body: {} })).body;
  ok(check0.unusedFiles === 0 && check0.total.files === media0.usage.files, 'files uploaded today are never offered for deletion', check0);
  const clean = (body) => http('POST', `/platform/tenants/${tenantId}/media/clean`, { token: pt, body });
  ok((await clean({ expectedFiles: 1, password: 'not-it' })).body.error?.code === 'wrong_password', 'a clean-up needs the password');
  ok((await clean({ expectedFiles: 3, password: newPassword })).body.error?.code === 'files_changed', 'nothing is deleted when the count is not what was checked');
  ok((await http('GET', `/platform/tenants/${tenantId}/media`, { token: pt })).body.usage.files === media0.usage.files, 'and every file is still there');
  ok((await http('PUT', '/platform/media/settings', { token: pt, body: { autoMode: 'sometimes' } })).status === 400, 'the automatic clean-up is off, report or on');
  const mediaMode = await http('PUT', '/platform/media/settings', { token: pt, body: { autoMode: media0.settings.autoMode } });
  ok(mediaMode.status === 200 && mediaMode.body.autoMode === media0.settings.autoMode, 'the automatic clean-up mode is saved');

  // ---- migrations: what is applied, and applying from the console
  const mig = async (token = pt) => http('GET', '/platform/migrations', { token });
  const applyMig = (body, token = pt) => http('POST', '/platform/migrations/apply', { token, body: { backup: false, password: newPassword, ...body } });
  ok((await mig(owner)).status === 401 && (await applyMig({ hash: 'a'.repeat(64) }, owner)).status === 401, 'restaurant owners cannot see or apply migrations');
  let m = (await mig()).body;
  ok(m.items.every((i) => i.state === 'applied') && m.problem === null, 'every migration is applied', m.items?.filter((i) => i.state !== 'applied'));
  ok(m.checks.length === 8 && m.checks.every((c) => c.ok), 'database safety checks pass', m.checks?.filter((c) => !c.ok));
  ok((await http('GET', `/platform/migrations/file?path=${encodeURIComponent(m.items[0].path)}`, { token: pt })).body.sql.includes('CREATE'), 'a migration file can be read');
  for (const bad of ['../.env', 'db/../.env', 'package.json'])
    ok((await http('GET', `/platform/migrations/file?path=${encodeURIComponent(bad)}`, { token: pt })).status === 404, `only migration files can be read, not ${bad}`);
  ok((await applyMig({ hash: m.hash, password: 'not-it' })).body.error?.code === 'wrong_password', 'applying migrations needs the password');
  if (m.canApply && process.env.DATABASE_MIGRATION_URL) {
    ok((await applyMig({ hash: m.hash })).body.error?.code === 'nothing_pending', 'nothing to apply is not an error run');
    const { default: pg } = await import('pg');
    const db = new pg.Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
    await db.connect();
    const file = 'db/functions/R__82_platform_migrations.sql';
    const was = (await db.query('SELECT checksum, previous FROM meta.repeatable_scripts WHERE path = $1', [file])).rows[0];
    // As if the database had an earlier version of this file.
    await db.query(`UPDATE meta.repeatable_scripts SET checksum = 'x', previous = '{}' WHERE path = $1`, [file]);
    m = (await mig()).body;
    ok(m.items.filter((i) => i.state === 'pending').map((i) => i.path).join() === file, 'a changed file shows as pending');
    ok((await applyMig({ hash: 'a'.repeat(64) })).body.error?.code === 'plan_changed', 'only the list that was shown can be applied');
    ok((await applyMig({ hash: m.hash })).status === 202, 'pending files are applied from the console');
    for (let i = 0; i < 40 && (i === 0 || m.running); i++) { await new Promise((r) => setTimeout(r, 250)); m = (await mig()).body; }
    ok(m.last?.ok && m.items.every((i) => i.state === 'applied') && m.runs[0].actor === opsEmail && m.runs[0].applied.join() === file, 'the run is finished and recorded', m.last);
    // As if the database had moved on: this server must not put its old copy back.
    await db.query(`UPDATE meta.repeatable_scripts SET checksum = 'newer', previous = ARRAY[$2] WHERE path = $1`, [file, was.checksum]);
    m = (await mig()).body;
    ok(m.problem?.includes('newer') && (await applyMig({ hash: m.hash })).body.error?.code === 'database_newer', 'an older server cannot undo newer functions');
    await db.query('UPDATE meta.repeatable_scripts SET checksum = $2, previous = $3 WHERE path = $1', [file, was.checksum, was.previous]);
    await db.end();
  }

  ok((await http('POST', `/platform/tenants/${tenantId}/status`, { token: pt, body: { status: 'suspended', reason: 'E2E check' } })).status === 204, 'tenant suspended');
  const blocked = await http('POST', '/public/sessions', { body: { qrToken } });
  ok(blocked.status === 422 && blocked.body.error.code === 'restaurant_unavailable', 'suspended tenant cannot take new orders');
  await http('POST', `/platform/tenants/${tenantId}/status`, { token: pt, body: { status: 'active', reason: 'E2E done' } });

  // ---- onboarding with a temporary password
  ok((await http('POST', '/platform/tenants', { token: owner, body: {} })).status === 401, 'staff cannot onboard restaurants');
  const ownerEmail = `new-owner-${run}@e2e.test`;
  const created = await http('POST', '/platform/tenants', { token: pt, body: {
    restaurantName: `Onboarded ${run}`, slug: `onboarded-${run}`, currency: 'PKR', timezone: 'Asia/Karachi', branchName: 'Gulberg',
    ownerName: 'Nadia', ownerEmail, planCode: 'starter', billingCycle: 'monthly', sendEmail: true, theme: 'royal' } });
  ok(created.status === 201 && /^[A-Za-z0-9]{4}(-[A-Za-z0-9]{4}){3}$/.test(created.body.credentials.tempPassword), 'platform onboards a restaurant with a temporary password', created.body);
  const temp = created.body.credentials.tempPassword;
  const newTenant = created.body.tenantId;
  ok((await http('GET', `/platform/tenants/${newTenant}`, { token: pt })).body.theme === 'royal', 'a new restaurant gets the theme chosen when onboarding it');
  const tl = await http('POST', '/auth/login', { body: { email: ownerEmail, password: temp } });
  ok(tl.status === 200 && tl.body.user.mustChangePassword === true, 'owner signs in with the temporary password and must change it');
  const me403 = await http('GET', '/me', { token: tl.body.accessToken });
  ok(me403.status === 403 && me403.body.error.code === 'password_change_required', 'temporary password unlocks nothing else');
  const cpHeaders = { Origin: ORIGIN, 'X-Dinecore-Client': '1' };
  ok((await http('POST', '/auth/change-password', { token: tl.body.accessToken, headers: cpHeaders, body: { currentPassword: 'wrong-one', newPassword: 'nadia-new-password-1' } })).status === 400, 'change password checks the current one');
  ok((await http('POST', '/auth/change-password', { token: tl.body.accessToken, headers: cpHeaders, body: { currentPassword: temp, newPassword: temp } })).body.error.code === 'same_password', 'new password must differ');
  const cp = await http('POST', '/auth/change-password', { token: tl.body.accessToken, headers: cpHeaders, body: { currentPassword: temp, newPassword: 'nadia-new-password-1' } });
  ok(cp.status === 200 && cp.body.user.mustChangePassword === false, 'owner chooses their own password');
  ok((await http('GET', '/me', { token: cp.body.accessToken })).status === 200, 'new session works');
  ok((await http('POST', '/auth/login', { body: { email: ownerEmail, password: temp } })).status === 401, 'temporary password no longer works');

  // ---- membership plans: four, and each gives exactly what it says
  const planList = (await http('GET', '/platform/plans', { token: pt })).body.items;
  ok(planList.map((p) => p.code).join() === 'trial,starter,growth,business', 'there are four plans', planList.map((p) => p.code));
  ok((await http('PUT', '/platform/plans/extra', { token: pt, body: { ...planList[1], name: 'Extra' } })).status === 404, 'no other plan can be added');
  ok((await http('PUT', '/platform/plans/trial', { token: pt, body: { ...planList[0], isActive: false } })).body.error?.code === 'trial_needed', 'the free trial stays available');
  ok((await http('PUT', '/platform/plans/growth', { token: pt, body: planList[2] })).body.priceMonthly === planList[2].priceMonthly, 'a plan can be edited');
  const signIn = async () => (await http('POST', '/auth/login', { body: { email: ownerEmail, password: 'nadia-new-password-1', replace: true } })).body.accessToken;
  let nadia = await signIn();
  const day = new Date().toISOString().slice(0, 10);
  const nadiaBranch = created.body.branchId;
  const planUse = async () => [
    (await http('GET', `/reports/sales?branchId=${nadiaBranch}&from=${day}&to=${day}`, { token: nadia })).status,
    (await http('GET', `/branches/${nadiaBranch}/pay-settings`, { token: nadia })).status].join();
  const addBranch = (name) => http('POST', '/branches', { token: nadia, body: { name, timezone: 'Asia/Karachi' } });
  ok((await planUse()) === '403,403', 'Starter: no reports, no payroll', await planUse());
  ok((await addBranch('Second')).body.error?.code === 'plan_limit', 'Starter: one branch only');
  const setPlan = (id, planCode, paidThrough = null) => http('POST', `/platform/tenants/${id}/subscription`, { token: pt, body: { planCode, billingCycle: 'monthly', billingEmail: `billing-${run}@e2e.test`, paidThrough } });
  const toGrowth = await setPlan(newTenant, 'growth');
  ok(toGrowth.status === 204, 'restaurant moved to Growth', toGrowth.body);
  nadia = await signIn();
  ok((await planUse()) === '200,403', 'Growth: reports, but no payroll', await planUse());
  ok((await addBranch('Second')).status === 201, 'Growth: more branches');
  const mineNow = (await http('GET', '/tenant', { token: nadia })).body;
  ok(mineNow.plan_name === 'Growth' && mineNow.used_branches === 2 && mineNow.max_branches === planList[2].maxBranches, 'the restaurant sees its plan and how much is used', mineNow);

  // ---- the plan's storage for photos and 3D models (put back before checking, so a failure leaves the plan as it was)
  await http('PUT', '/platform/plans/growth', { token: pt, body: { ...planList[2], maxMediaMb: 10 } });
  const bigModel = Buffer.alloc(11 * 1024 * 1024);
  bigModel.write('glTF', 0);
  bigModel.writeUInt32LE(2, 4);
  const bigForm = new FormData();
  bigForm.append('file', new Blob([bigModel]), 'big.glb');
  const tooBig = await http('POST', '/media', { token: nadia, raw: bigForm });
  const smallForm = new FormData();
  smallForm.append('file', new Blob([png], { type: 'image/png' }), 'dish.png');
  const small = await http('POST', '/media', { token: nadia, raw: smallForm });
  const restoredPlan = await http('PUT', '/platform/plans/growth', { token: pt, body: planList[2] });
  ok(tooBig.status === 413 && tooBig.body.error?.code === 'media_quota', 'an upload past the plan\'s photo storage is refused', tooBig.body);
  ok(small.status === 201, 'a small one still fits');
  ok(restoredPlan.body.maxMediaMb === planList[2].maxMediaMb, 'the plan\'s storage limit is saved', restoredPlan.body);

  // ---- a plan that runs out: 7 extra days when paid, none for the trial, then no new orders
  const ago = (days) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
  const joinTable = () => http('POST', '/public/sessions', { body: { qrToken } });
  const stateNow = async () => (await http('GET', '/tenant', { token: owner })).body.plan_state;
  await setPlan(tenantId, 'growth', ago(3));
  ok((await stateNow()) === 'grace' && (await joinTable()).status === 201, 'paid plan, 3 days late: still working');
  await http('GET', '/platform/overview', { token: pt });
  ok((await http('GET', `/platform/tenants/${tenantId}`, { token: pt })).body.subscriptionStatus === 'past_due', 'a late restaurant is marked past due');
  await setPlan(tenantId, 'growth', ago(9));
  ok((await stateNow()) === 'ended' && (await joinTable()).body.error?.code === 'restaurant_unavailable', 'paid plan, 9 days late: guests cannot start');
  const endedTable = (await http('GET', `/branches/${branchId}/floor`, { token: owner })).body.tables.find((x) => x.isActive && !x.linkedTo);
  const endedOrder = await http('POST', `/tables/${endedTable.id}/orders`, { token: owner, headers: { 'Idempotency-Key': randomUUID() }, body: { items: [{ menuItemId: item.body.id, variantId: full.id, quantity: 1 }] } });
  ok(endedOrder.body.error?.code === 'plan_ended', 'staff cannot place new orders either', endedOrder.body);
  ok((await http('GET', `/branches/${branchId}/cashier`, { token: owner })).status === 200, 'open bills can still be handled');
  await setPlan(tenantId, 'trial', ago(1));
  ok((await stateNow()) === 'ended', 'the free trial has no extra days');
  await setPlan(tenantId, 'trial', new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10));
  ok((await stateNow()) === 'ok' && (await joinTable()).status === 201, 'extended: everything works again');

  // ---- invoices, reminders, payment
  const inv = await http('POST', `/platform/tenants/${newTenant}/invoices`, { token: pt, body: { dueDays: 0, sendEmail: true } });
  ok(inv.status === 201 && inv.body.invoice.amount === planList[2].priceMonthly && inv.body.invoice.status === 'open', 'invoice issued with a due date', inv.body);
  ok((await http('POST', `/platform/tenants/${newTenant}/invoices`, { token: pt, body: {} })).body.error?.code === 'open_invoice_exists', 'no second invoice while one is unpaid');
  const due = await http('GET', `/platform/invoices?filter=open&tenantId=${newTenant}`, { token: pt });
  ok(due.body.total === 1 && due.body.items[0].billingEmail === `billing-${run}@e2e.test`, 'billing list shows what is due and who pays');
  const rem = await http('POST', `/platform/invoices/${inv.body.invoice.id}/remind`, { token: pt });
  ok(rem.status === 200 && rem.body.sent === 1, 'payment reminder sent');
  const ov = await http('GET', '/platform/overview', { token: pt });
  ok(Array.isArray(ov.body.billing.outstanding) && ov.body.billing.openInvoices >= 1, 'overview shows outstanding payments');
  const paid = await http('POST', `/platform/invoices/${inv.body.invoice.id}/payment`, { token: pt, body: { method: 'bank_transfer', reference: `TX-${run}` } });
  ok(paid.status === 200 && paid.body.status === 'paid', 'payment recorded');
  let detail = (await http('GET', `/platform/tenants/${newTenant}`, { token: pt })).body;
  ok(detail.subscription.status === 'active' && detail.subscription.paidThrough && detail.openBalance === '0', 'payment extends the membership');

  // ---- messages, pausing one restaurant, maintenance mode
  const notice = (body, token = pt) => http('POST', '/platform/notices', { token, body: { tenantId, tone: 'danger', message: 'Your bill is unpaid', ...body } });
  const endNotice = (id) => http('POST', `/platform/notices/${id}/end`, { token: pt });
  const nowIso = () => new Date().toISOString();
  ok((await http('GET', '/platform/notices', { token: owner })).status === 401 && (await notice({}, owner)).status === 401, 'restaurants cannot send or lift messages');
  const guestNow = (await joinTable()).body.guestToken;
  const staffSees = async (token = owner) => (await http('GET', '/service', { token })).body;
  const guestSees = async (path = '/public/service') => (await http('GET', path, { guest: guestNow })).body;
  const banner = await notice({ stopsAt: new Date(Date.now() + 7 * 86_400_000).toISOString(), password: newPassword });
  const seen = await staffSees();
  ok(banner.status === 201 && seen.stopped === null && seen.notices[0].message === 'Your bill is unpaid' && seen.notices[0].stopsAt, 'a warning shows with the day the service stops', seen);
  ok((await guestSees()).notices.length === 0 && (await guestSees('/public/service?app=staff')).notices.length === 0, 'guests never see the message for staff');
  ok((await staffSees(b)).notices.length === 0, 'other restaurants do not see it');
  ok((await http('GET', `/branches/${branchId}/floor`, { token: owner })).status === 200, 'a warning stops nothing');
  await endNotice(banner.body.id);
  ok((await staffSees()).notices.length === 0, 'a removed message is gone at once');
  const listed = async () => (await http('GET', '/platform/notices?limit=200', { token: pt })).body.items.map((n) => n.id);
  ok(!(await listed()).includes(banner.body.id), 'a removed message is deleted, not kept in the list');
  ok((await endNotice(banner.body.id)).status === 404, 'and cannot be removed twice');
  const brief = await notice({ tone: 'info', message: 'Short note', endsAt: new Date(Date.now() + 1500).toISOString() });
  ok(brief.status === 201 && (await listed()).includes(brief.body.id), 'a message with an end time is listed while it shows');
  await new Promise((r) => setTimeout(r, 2000));
  ok(!(await listed()).includes(brief.body.id), 'and is deleted once it has ended by itself');
  ok((await notice({ stopsAt: nowIso(), password: 'not-it' })).body.error?.code === 'wrong_password' && (await notice({ stopsAt: nowIso() })).status === 400, 'stopping a restaurant needs the password');
  const pause = await notice({ stopsAt: nowIso(), password: newPassword });
  const refusedStaff = await http('GET', `/branches/${branchId}/floor`, { token: owner });
  ok(refusedStaff.status === 503 && refusedStaff.body.error.code === 'service_stopped' && refusedStaff.body.error.message === 'Your bill is unpaid', 'paused: staff cannot work and see why', refusedStaff.body);
  const refusedGuest = await http('GET', '/public/menu', { guest: guestNow });
  ok(refusedGuest.status === 503 && !JSON.stringify(refusedGuest.body).includes('unpaid'), 'paused: guests are refused without the reason', refusedGuest.body);
  const qrPaused = (await http('GET', `/public/qr/${qrToken}`)).body;
  ok(qrPaused.unavailableReason === 'service_stopped' && !('tenantId' in qrPaused) && !JSON.stringify(qrPaused).includes('unpaid'), 'paused: the table QR says ordering is not available', qrPaused);
  ok((await joinTable()).body.error?.code === 'service_stopped', 'paused: the database refuses new guests itself');
  ok((await http('GET', '/branches', { token: b })).status === 200, 'paused: other restaurants keep working');
  await endNotice(pause.body.id);
  ok((await http('GET', `/branches/${branchId}/floor`, { token: owner })).status === 200, 'back on: staff work again at once');
  const closedAll = await notice({ tenantId: null, message: 'Updating', guestMessage: 'Back in 10 minutes', stopsAt: nowIso(), password: newPassword });
  ok((await http('GET', '/branches', { token: b })).body.error?.message === 'Updating' && (await http('GET', '/public/menu', { guest: guestNow })).body.error?.message === 'Back in 10 minutes', 'maintenance stops everyone, with a text for guests');
  ok((await http('GET', '/public/service?app=staff')).body.stopped?.everyone === true, 'maintenance shows before signing in');
  ok((await http('GET', '/platform/overview', { token: pt })).status === 200 && (await fetch(`${API.replace('/api/v1', '')}/health`)).status === 200, 'the console and the health check keep working');
  await endNotice(closedAll.body.id);
  ok((await notice({ untilPaid: true, stopsAt: nowIso(), password: newPassword })).body.error?.code === 'no_open_invoice', '"until paid" needs an unpaid invoice');
  const bill2 = await http('POST', `/platform/tenants/${newTenant}/invoices`, { token: pt, body: { dueDays: 0, sendEmail: false } });
  await notice({ tenantId: newTenant, untilPaid: true, stopsAt: nowIso(), password: newPassword });
  ok((await http('GET', '/branches', { token: nadia })).status === 503, 'paused until the bill is paid');
  await http('POST', `/platform/invoices/${bill2.body.invoice.id}/payment`, { token: pt, body: { method: 'cash' } });
  ok((await http('GET', '/branches', { token: nadia })).status === 200, 'recording the payment switches the restaurant back on');
  ok(!(await http('GET', '/platform/notices?limit=200', { token: pt })).body.items.some((n) => n.tenantId === newTenant && n.untilPaid), 'and deletes the "until paid" pause');

  // ---- restaurant email provider (SMTP to the local Mailpit; secrets are write-only)
  const smtpSecret = `smtp-secret-${run}`;
  ok((await http('PUT', `/platform/tenants/${newTenant}/email`, { token: pt, body: {
    provider: 'smtp', fromEmail: `hello@onboarded-${run}.test`, fromName: `Onboarded ${run}`, secret: smtpSecret,
    smtpHost: 'localhost', smtpPort: Number((process.env.SMTP_URL ?? 'smtp://localhost:1026').split(':').pop()), smtpSecure: false } })).status === 204, 'email provider saved');
  detail = (await http('GET', `/platform/tenants/${newTenant}`, { token: pt })).body;
  ok(detail.email.provider === 'smtp' && detail.email.secretHint === smtpSecret.slice(-4) && !JSON.stringify(detail).includes(smtpSecret), 'provider secret is never returned');
  const test = await http('POST', `/platform/tenants/${newTenant}/email/test`, { token: pt, body: { to: ownerEmail } });
  ok(test.status === 200 && test.body.ok === true, 'test email sent through the restaurant provider', test.body);
  ok((await http('PUT', `/platform/tenants/${newTenant}/email`, { token: pt, body: { provider: 'brevo', fromEmail: 'x@y.test', fromName: 'X' } })).body.error?.code === 'secret', 'switching provider requires its API key');
  await http('PUT', `/platform/tenants/${newTenant}/email`, { token: pt, body: { provider: 'brevo', fromEmail: 'x@y.test', fromName: 'X', secret: 'xkeysib-invalid-e2e' } });
  const bad = await http('POST', `/platform/tenants/${newTenant}/email/test`, { token: pt, body: { to: ownerEmail } });
  ok(bad.status === 200 && bad.body.ok === false && typeof bad.body.error === 'string', `bad provider key is reported (${bad.body.error})`);

  // ---- modules: plans tick them, restaurants can be overridden, the database refuses what is off
  const mods = await http('GET', '/platform/modules', { token: pt });
  ok(mods.status === 200 && mods.body.items.some((m) => m.code === 'payroll' && !m.core) && mods.body.items.some((m) => m.code === 'ordering' && m.core), 'platform lists the module catalog');
  ok((await http('GET', '/platform/modules', { token: owner })).status === 401, 'staff cannot read the module catalog');
  const pm = await http('PUT', '/platform/plans/growth/modules', { token: pt, body: { modules: [...planList[2].modules, 'payroll'] } });
  ok(pm.status === 200 && pm.body.modules.includes('payroll'), 'plan modules ticked', pm.body);
  ok((await http('PUT', '/platform/plans/growth/modules', { token: pt, body: { modules: planList[2].modules } })).body.modules.join() === planList[2].modules.join(), 'and unticked');
  ok((await http('PUT', '/platform/plans/growth/modules', { token: pt, body: { modules: ['ordering'] } })).status === 400, 'core modules cannot be unticked or listed');
  ok((await http('GET', `/branches/${branchId}/pay-settings`, { token: owner })).status === 200, 'payroll works while the module is on');
  const off = await http('PUT', `/platform/tenants/${tenantId}/modules`, { token: pt, body: { overrides: { payroll: false, ai: false } } });
  ok(off.status === 200 && off.body.items.find((m) => m.code === 'payroll').on === false, 'payroll switched off for one restaurant');
  ok((await http('GET', `/branches/${branchId}/pay-settings`, { token: owner })).status === 403, 'the database refuses payroll while it is off (even with an old token)');
  ok(!(await http('GET', '/modules', { token: owner })).body.items.includes('payroll'), 'the staff app is told payroll is off');
  const aiGuest = (await http('POST', '/public/sessions', { body: { qrToken } })).body.guestToken;
  ok((await http('GET', '/public/menu', { guest: aiGuest })).body.features?.ai === false, 'the guest menu says the AI concierge is off');
  ok((await http('POST', '/public/ai/concierge', { guest: aiGuest, body: { question: 'spicy?' } })).status === 403, 'the AI concierge is refused while off');
  const relog = await http('POST', '/auth/login', { body: { email: `owner-${run}@e2e.test`, password: 'correct-horse-battery' } });
  ok(relog.status === 200 && !relog.body.user.permissions.includes('payroll.manage'), 'a new sign-in leaves out the switched-off permissions');
  ok((await http('PUT', `/platform/tenants/${tenantId}/modules`, { token: pt, body: { overrides: { games: 'yes' } } })).status === 400, 'overrides must be true or false');
  await http('PUT', `/platform/tenants/${tenantId}/modules`, { token: pt, body: { overrides: {} } });
  ok((await http('GET', `/branches/${branchId}/pay-settings`, { token: owner })).status === 200, 'back on: payroll follows the plan again');

  // ---- support password reset, cancellation, resume
  const reset = await http('POST', `/platform/users/${created.body.userId}/reset-password`, { token: pt, body: { sendEmail: false } });
  ok(reset.status === 200 && reset.body.credentials.tempPassword !== temp, 'platform issues a new temporary password');
  ok((await http('POST', '/auth/refresh', { headers: { ...cpHeaders, Cookie: `dc_rt=${/dc_rt=([^;]+)/.exec(cp.headers.get('set-cookie') ?? '')?.[1]}` } })).status === 401, 'reset signs the user out everywhere');
  const rl = await http('POST', '/auth/login', { body: { email: ownerEmail, password: reset.body.credentials.tempPassword } });
  ok(rl.status === 200 && rl.body.user.mustChangePassword, 'reset password must be changed at sign-in');
  const cancel = await http('POST', `/platform/tenants/${newTenant}/cancel`, { token: pt, body: { mode: 'period_end', reason: 'E2E cancel' } });
  ok(cancel.status === 200 && cancel.body.mode === 'period_end', 'membership set to end with the paid period');
  ok((await http('POST', `/platform/tenants/${newTenant}/resume`, { token: pt, body: { reason: 'E2E resume' } })).status === 204, 'cancellation withdrawn');
  ok((await http('POST', `/platform/tenants/${newTenant}/cancel`, { token: pt, body: { mode: 'immediate', reason: 'E2E close' } })).body.mode === 'immediate', 'membership cancelled now');
  const closed = await http('POST', '/auth/login', { body: { email: ownerEmail, password: reset.body.credentials.tempPassword } });
  ok(closed.status === 403 && closed.body.error.code === 'membership_ended', 'cancelled restaurant cannot sign in');
  ok((await http('POST', `/platform/tenants/${newTenant}/resume`, { token: pt, body: { reason: 'E2E reopen' } })).status === 204, 'membership resumed');
  ok((await http('POST', '/auth/login', { body: { email: ownerEmail, password: reset.body.credentials.tempPassword, replace: true } })).status === 200, 'resumed restaurant can sign in again');

  // ---- deleting a restaurant for good, then putting it back from its backup file
  {
    const name = `E2E Bistro ${run}`;
    const photo = `${BASE}${up.body.url}`;
    const start = (body, token = pt) => dl(`tenants/${tenantId}/delete/start`, body, token);
    const finish = (sha256) => http('POST', `/platform/tenants/${tenantId}/delete/finish`, { token: pt, body: { sha256 } });
    const ownerLogin = () => http('POST', '/auth/login', { body: { email: `owner-${run}@e2e.test`, password: 'correct-horse-battery', replace: true } });
    const restore = (file, password) => fetch(`${API}/platform/restore`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Confirm-Password': password, Authorization: `Bearer ${pt}` }, body: file });

    ok((await start({ confirmName: name, password: 'x' }, owner)).status === 401, 'a restaurant owner cannot delete restaurants');
    ok((await start({ confirmName: 'Some other place', password: newPassword })).status === 400, 'delete needs the restaurant\'s name typed exactly');
    ok((await start({ confirmName: name, password: 'not-it' })).status === 400, 'delete needs the admin\'s password');
    ok((await ownerLogin()).status === 200, '…and a refused delete changes nothing');

    // Started, then changed mind: closed meanwhile, open again afterwards.
    const first = await start({ confirmName: name.toUpperCase(), password: newPassword });
    const firstFile = Buffer.from(await first.arrayBuffer());
    ok(first.status === 200 && createHash('sha256').update(firstFile).digest('hex') === first.headers.get('x-backup-sha256'), 'delete starts by sending the backup file and its fingerprint');
    ok((await ownerLogin()).status === 403, 'while a delete is under way the restaurant is closed');
    ok((await http('GET', `/public/qr/${qrToken}`)).body.unavailableReason, '…and guests cannot order');
    ok((await finish('0'.repeat(64))).body.error?.code === 'backup_mismatch', 'a file that did not arrive whole deletes nothing');
    ok((await http('POST', `/platform/tenants/${tenantId}/delete/cancel`, { token: pt, body: {} })).status === 204, 'a started delete can be called off');
    ok((await ownerLogin()).status === 200 && !(await http('GET', `/public/qr/${qrToken}`)).body.unavailableReason, '…and the restaurant works again as before');

    // For real.
    const res = await start({ confirmName: name, password: newPassword });
    const file = Buffer.from(await res.arrayBuffer());
    const sha = createHash('sha256').update(file).digest('hex');
    const saved = JSON.parse(gunzipSync(file).toString());
    ok(/before-delete\.json\.gz/.test(res.headers.get('content-disposition')) && saved.tables.payments?.length > 0 && Object.keys(saved.media).length > 0,
      'the backup holds everything: payments, orders and photos');
    const gone = await finish(sha);
    ok(gone.status === 200 && gone.body.rows >= Number(res.headers.get('x-backup-rows')), `restaurant deleted (${gone.body.rows} rows)`);
    ok((await http('GET', `/platform/tenants/${tenantId}`, { token: pt })).status === 404, 'it is gone from the platform');
    ok((await ownerLogin()).status === 401, 'its staff cannot sign in');
    ok((await http('GET', `/public/qr/${qrToken}`)).status === 404, 'its QR codes no longer work');
    ok((await fetch(photo)).status === 404, 'its photos are gone from the server');
    ok((await http('GET', `/platform/tenants/${newTenant}`, { token: pt })).status === 200, 'other restaurants are untouched');
    ok((await http('GET', '/platform/audit?limit=5&offset=0', { token: pt })).body.items.some((x) => x.action === 'platform.tenant_deleted'), 'the delete stays in the platform log');

    // Back from the file.
    ok((await restore(file, 'not-it')).status === 400, 'restoring needs the admin\'s password');
    ok((await restore(Buffer.from('{"hello":1}'), newPassword)).status === 400, 'only a DineCore backup can be restored');
    const forged = JSON.parse(JSON.stringify(saved));
    forged.tables.reviews = [...(forged.tables.reviews ?? []), { ...(forged.tables.orders[0]), tenant_id: newTenant }];
    ok((await restore(Buffer.from(JSON.stringify(forged)), newPassword)).status === 400, 'a file cannot write rows into another restaurant');
    const back = await restore(file, newPassword);
    const backBody = await back.json();
    ok(back.status === 201 && backBody.tenantId === tenantId && backBody.files === Object.keys(saved.media).length, `restored from the file (${backBody.rows} rows, ${backBody.files} photos)`);
    ok((await restore(file, newPassword)).status === 409, 'a restaurant that is here cannot be restored twice');
    // Before anyone signs in (a sign-in notes the time on the user): every row as it was.
    const again = JSON.parse(gunzipSync(Buffer.from(await (await dl(`tenants/${tenantId}/backup-file`, { password: newPassword })).arrayBuffer())).toString());
    const sorted = (rows = []) => JSON.stringify([...rows].sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y))));
    const differ = Object.keys(saved.tables).filter((t) => t !== 'audit_logs' && sorted(saved.tables[t]) !== sorted(again.tables[t]));
    ok(differ.length === 0, `every row is back exactly as it was, amounts, times and ids included${differ.length ? ` (differs: ${differ.join(', ')})` : ''}`);
    ok(saved.tables.audit_logs.every((a) => again.tables.audit_logs.some((b) => b.id === a.id)), '…and its audit log too');
    ok(again.media && Object.keys(again.media).join() === Object.keys(saved.media).join(), '…and its photos');
    ok((await ownerLogin()).status === 200, 'its staff sign in again with their own passwords');
    ok(!(await http('GET', `/public/qr/${qrToken}`)).body.unavailableReason && (await fetch(photo)).status === 200, 'its QR codes and photos work again');
  }
}

// ------------------------------------------------------------------ AI (disabled unless configured)
const ai = await http('POST', '/public/ai/concierge', { guest: (await http('POST', '/public/sessions', { body: { qrToken } })).body.guestToken, body: { question: 'something spicy' } });
ok([200, 503].includes(ai.status), `AI concierge endpoint (${ai.status === 200 ? 'answered' : 'not configured'})`);

staffSocket.close();
guestSocket.close();
console.log(`\nALL ${passed} API CHECKS PASSED`);
process.exit(0);
