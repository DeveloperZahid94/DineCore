#!/usr/bin/env node
/**
 * Seeds a realistic demo restaurant THROUGH THE PUBLIC API (so every rule applies).
 *   node tools/dev/seed-demo.mjs            (API must be running)
 *
 * Accounts created (password for all: demo-password-123):
 *   owner@spiceroute.demo   Restaurant Owner
 *   chef@spiceroute.demo    Chef
 *   waiter@spiceroute.demo  Waiter
 *   cashier@spiceroute.demo Cashier
 *   ops@dinecore.demo       Platform admin (dev only; fixed TOTP secret for the quick-login link)
 * Platform billing demo: Spice Route on the Growth plan with an open invoice,
 * plus "Harbour Grill", onboarded by the platform with a temporary password.
 * Re-running is safe: it signs in to the existing demo instead of failing.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { generate } from 'otplib';

const BASE = process.env.API_URL ?? 'http://localhost:3000';
const API = `${BASE}/api/v1`;
const PASSWORD = 'demo-password-123';
const img = (id) => `https://images.unsplash.com/photo-${id}?auto=format&fit=crop&w=900&q=70`;
const AVOCADO = 'https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/main/Models/Avocado/glTF-Binary/Avocado.glb';

async function http(method, path, { token, guest, body, headers = {} } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(guest ? { 'X-Guest-Token': guest } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : undefined;
  if (!res.ok && res.status !== 409) throw new Error(`${method} ${path} -> ${res.status} ${text}`);
  return { status: res.status, body: json };
}

// ------------------------------------------------------------------ platform demo admin (dev quick-login)
const root = resolve(import.meta.dirname, '..', '..');
if (existsSync(join(root, '.env'))) process.loadEnvFile(join(root, '.env'));
if (process.env.PLATFORM_MFA_KEY && process.env.DATABASE_MIGRATION_URL) {
  try {
    execFileSync(process.execPath, [join(root, 'tools/platform/create-admin.mjs'), '--demo'], { stdio: 'ignore' });
  } catch {
    console.warn('Could not create the demo platform admin (is the database running?)');
  }
}

// ------------------------------------------------------------------ platform billing demo (idempotent)
async function seedPlatformBilling() {
  if (!process.env.PLATFORM_MFA_KEY) return;
  const login = await http('POST', '/platform/auth/login', {
    body: { email: 'ops@dinecore.demo', password: PASSWORD, totp: await generate({ secret: 'DINECOREDEMOPLATFORMTOTPSECRETKY' }) },
  });
  if (login.status !== 200) return console.warn('Platform demo admin could not sign in; skipping billing demo');
  const P = { token: login.body.accessToken };
  const find = async (q) => (await http('GET', `/platform/tenants?search=${encodeURIComponent(q)}`, P)).body.items[0];

  const spice = await find('spice-route-demo');
  if (spice && spice.planCode === 'trial') {
    await http('POST', `/platform/tenants/${spice.id}/subscription`, { ...P, body: { planCode: 'growth', billingCycle: 'monthly', billingEmail: 'accounts@spiceroute.demo' } });
    await http('POST', `/platform/tenants/${spice.id}/invoices`, { ...P, body: { dueDays: 7, sendEmail: false, notes: 'First month on Growth' } });
  }

  if (!(await find('harbour-grill-demo'))) {
    const hg = await http('POST', '/platform/tenants', { ...P, body: {
      restaurantName: 'Harbour Grill', slug: 'harbour-grill-demo', currency: 'PKR', timezone: 'Asia/Karachi', branchName: 'Clifton',
      ownerName: 'Omar Siddiqui', ownerEmail: 'owner@harbourgrill.demo', planCode: 'starter', billingCycle: 'monthly', sendEmail: false } });
    if (hg.status === 201) {
      const first = await http('POST', `/platform/tenants/${hg.body.tenantId}/invoices`, { ...P, body: { dueDays: 0, sendEmail: false } });
      await http('POST', `/platform/invoices/${first.body.invoice.id}/payment`, { ...P, body: { method: 'bank_transfer', reference: 'HBL-204518' } });
      await http('POST', `/platform/tenants/${hg.body.tenantId}/invoices`, { ...P, body: { dueDays: 3, sendEmail: false } });
      console.log(`Harbour Grill onboarded: owner@harbourgrill.demo / temporary password ${hg.body.credentials.tempPassword} (must be changed at first sign-in)`);
    }
  }
}

// ------------------------------------------------------------------ diet marks & allergens (idempotent)
const DIET = {
  'Butter Chicken Karahi': ['non_veg', ['milk']],
  'Chicken Tikka Boti': ['non_veg', ['milk', 'mustard']],
  'Ribeye Steak Frites': ['non_veg', ['milk']],
  'Peshawari Chicken Pulao': ['non_veg', []],
  'Avocado Garden Bowl': ['vegan', ['sesame']],
  'Salmon Poke Bowl': ['non_veg', ['fish', 'soy', 'sesame']],
  'Chilli Prawn Linguine': ['non_veg', ['crustaceans', 'gluten', 'milk']],
  'Double Smash Burger': ['non_veg', ['gluten', 'milk', 'eggs', 'sesame']],
  'Classic Beef Burger': ['non_veg', ['gluten', 'milk', 'sesame']],
  'Tikka Fire Pizza': ['non_veg', ['gluten', 'milk']],
  'Sprinkle Donut Stack': ['egg', ['gluten', 'milk', 'eggs']],
  'Signature Mocktail Flight': ['vegan', []],
};
async function seedDietAndAllergens(token) {
  const menu = (await http('GET', '/menu', { token })).body;
  for (const it of menu?.items ?? []) {
    const d = DIET[it.name];
    if (!d || (it.tags.includes(d[0]) && (it.allergens?.length ?? 0) === d[1].length)) continue;
    const { id, version, soldOutBranchIds: _s, ...rest } = it;
    const tags = [d[0], ...it.tags.filter((t) => !['veg', 'vegan', 'egg', 'non_veg'].includes(t))];
    await http('PUT', `/menu/items/${id}`, { token, body: { ...rest, version, tags, allergens: d[1] } });
  }
}

// ------------------------------------------------------------------ owner
let owner;
const reg = await http('POST', '/auth/register', {
  body: {
    restaurantName: 'Spice Route', slug: 'spice-route-demo', currency: 'PKR', ownerName: 'Ayesha Khan',
    email: 'owner@spiceroute.demo', password: PASSWORD, branchName: 'Gulberg', timezone: 'Asia/Karachi',
  },
});
if (reg.status === 409) {
  owner = (await http('POST', '/auth/login', { body: { email: 'owner@spiceroute.demo', password: PASSWORD } })).body.accessToken;
  console.log('Demo already exists — signed in as owner@spiceroute.demo');
  await seedDietAndAllergens(owner);
  await seedPlatformBilling();
  process.exit(0);
}
owner = reg.body.accessToken;
const branchId = reg.body.user.branchIds[0];
const T = { token: owner };

const tenant = (await http('GET', '/tenant', T)).body;
await http('PUT', '/tenant', { ...T, body: { version: tenant.version, name: 'Spice Route', currency: 'PKR', locale: 'en-PK', brandColor: '#ff8a3d' } });
const br = (await http('GET', `/branches/${branchId}`, T)).body;
await http('PUT', `/branches/${branchId}`, {
  ...T, body: { version: br.version, name: 'Gulberg', timezone: 'Asia/Karachi', phone: '+92 42 3577 0000', addressLine: '12-B Main Boulevard', city: 'Lahore', country: 'PK', taxInclusive: false, openingHours: {}, isActive: true },
});
const br2 = (await http('GET', `/branches/${branchId}`, T)).body;
await http('PUT', `/branches/${branchId}/settings`, {
  ...T, body: { version: br2.version, requireOrderConfirmation: false, receiptFooter: 'Thank you for dining with us! Follow @spiceroute' },
});
// Restaurant-wide taxes & charges (applied to every bill in every branch).
const taxes = (await http('GET', '/tax-settings', T)).body;
await http('PUT', '/tax-settings', {
  ...T, body: { version: taxes.version, pricesIncludeTax: false, registrationLabel: 'NTN', registrationNumber: '4567890-1', rules: [
    { name: 'Service charge', kind: 'charge', rate: '5' },
    { name: 'GST', kind: 'tax', rate: '16', appliesToCharges: true },
  ] },
});

// ------------------------------------------------------------------ stations & menu
const st = {};
for (const [name, color] of [['Grill', '#ff6b3d'], ['Hot line', '#ffb547'], ['Cold & Bar', '#5ad58d']]) {
  st[name] = (await http('POST', '/stations', { ...T, body: { name, color } })).body.id;
}
const cat = {};
for (const [i, [name, icon]] of [['BBQ & Grill', '🔥'], ['Mains', '🍛'], ['Bowls', '🥗'], ['Burgers & Pizza', '🍔'], ['Desserts', '🍩'], ['Drinks', '🍹']].entries()) {
  cat[name] = (await http('POST', '/menu/categories', { ...T, body: { name, icon, sortOrder: i } })).body.id;
}
const bread = { name: 'Add bread', minSelect: 0, maxSelect: 3, options: [{ name: 'Butter naan', price: '120' }, { name: 'Garlic naan', price: '180' }, { name: 'Tandoori roti', price: '60' }] };
const items = [
  ['Mains', 'Hot line', 'Butter Chicken Karahi', 'Charcoal-kissed chicken simmered in a velvety tomato, butter and fenugreek gravy. Served with saffron rice.', '1850', img('1585937421612-70a008356fbe'), null, ['spicy', 'chef_pick'], 20, 780, [['Half', '1850'], ['Full', '3400']], [bread, { name: 'Extras', minSelect: 0, maxSelect: 2, options: [{ name: 'Extra gravy', price: '150' }, { name: 'Mint raita', price: '120' }] }]],
  ['BBQ & Grill', 'Grill', 'Chicken Tikka Boti', 'Yoghurt and red-chilli marinated chicken, flame-grilled on skewers until smoky and juicy.', '1450', img('1599487488170-d11ec9c172f0'), null, ['spicy', 'gluten_free'], 18, 520, [['6 pieces', '1450'], ['12 pieces', '2650']], [bread]],
  ['BBQ & Grill', 'Grill', 'Ribeye Steak Frites', '300 g grain-fed ribeye, rosemary-garlic butter, hand-cut fries and peppercorn jus.', '4950', img('1600891964092-4316c288032e'), null, ['chef_pick', 'gluten_free'], 25, 1120, [], [{ name: 'How would you like it?', minSelect: 1, maxSelect: 1, options: [{ name: 'Medium rare', price: '0' }, { name: 'Medium', price: '0' }, { name: 'Well done', price: '0' }] }]],
  ['Mains', 'Hot line', 'Peshawari Chicken Pulao', 'Fragrant long-grain rice slow-cooked in bone broth with whole spices, carrots and tender chicken.', '1350', img('1603133872878-684f208fb84b'), null, ['gluten_free'], 15, 690, [], []],
  ['Bowls', 'Cold & Bar', 'Avocado Garden Bowl', 'Whole Hass avocado, roasted sweet potato, chickpeas, heirloom tomatoes and tahini-lime dressing.', '1650', img('1512621776951-a57141f2eefd'), AVOCADO, ['vegan', 'gluten_free', 'new'], 10, 540, [], [{ name: 'Add protein', minSelect: 0, maxSelect: 1, options: [{ name: 'Grilled tofu', price: '350' }, { name: 'Halloumi', price: '450' }] }]],
  ['Bowls', 'Cold & Bar', 'Salmon Poke Bowl', 'Seared salmon, sushi rice, edamame, sweetcorn, pickled cabbage and sesame-soy glaze.', '2850', img('1546069901-ba9599a7e63c'), null, ['new'], 12, 610, [], []],
  ['Mains', 'Hot line', 'Chilli Prawn Linguine', 'Tiger prawns, cherry tomatoes, garlic, chilli flakes and parsley tossed through bronze-cut linguine.', '2450', img('1563379926898-05f4575a45d8'), null, ['spicy'], 16, 820, [], []],
  ['Burgers & Pizza', 'Grill', 'Double Smash Burger', 'Two crispy-edged beef patties, aged cheddar, caramelised onion and house sauce on a toasted brioche.', '1750', img('1568901346375-23c9450c58cd'), null, ['chef_pick'], 14, 980, [], [{ name: 'Make it yours', minSelect: 0, maxSelect: 3, options: [{ name: 'Extra cheese', price: '150' }, { name: 'Jalapeños', price: '80' }, { name: 'Loaded fries', price: '450' }] }]],
  ['Burgers & Pizza', 'Grill', 'Classic Beef Burger', 'Flame-grilled beef, crisp lettuce, tomato, red onion and pickles. Simple and perfect.', '1290', img('1571091718767-18b5b1457add'), null, [], 12, 760, [], []],
  ['Burgers & Pizza', 'Hot line', 'Tikka Fire Pizza', 'Wood-fired base, chicken tikka, bell peppers, red onion, mozzarella and coriander drizzle.', '1990', img('1565299624946-b28f40a0ae38'), null, ['spicy'], 18, 1240, [['8 inch', '1990'], ['12 inch', '2890']], []],
  ['Desserts', 'Cold & Bar', 'Sprinkle Donut Stack', 'Three warm brioche donuts, dark chocolate glaze and rainbow sprinkles.', '690', img('1551024601-bec78aea704b'), null, ['veg'], 6, 720, [], []],
  ['Drinks', 'Cold & Bar', 'Signature Mocktail Flight', 'Three alcohol-free signatures: mint-lime mojito, pomegranate fizz and kiwi cooler.', '1190', img('1544145945-f90425340c7e'), null, ['vegan'], 5, 260, [], []],
];
for (const [i, [c, s, name, description, basePrice, imageUrl, modelUrl, tags, prepMinutes, calories, variants, addOnGroups]] of items.entries()) {
  await http('POST', '/menu/items', {
    ...T,
    body: {
      categoryId: cat[c], stationId: st[s], name, description, basePrice, imageUrl, modelUrl, tags, prepMinutes, calories, sortOrder: i,
      variants: variants.map(([n, p]) => ({ name: n, price: p })), addOnGroups,
    },
  });
}
const menu = (await http('GET', '/menu', T)).body.items;
const byName = Object.fromEntries(menu.map((m) => [m.name, m]));

// ------------------------------------------------------------------ floor
const areas = {};
for (const [i, name] of ['Main hall', 'Terrace', 'Family lounge'].entries()) {
  areas[name] = (await http('POST', `/branches/${branchId}/areas`, { ...T, body: { name, sortOrder: i } })).body.id;
}
const tablePlan = [['Main hall', ['1', '2', '3', '4', '5', '6']], ['Terrace', ['T1', 'T2', 'T3', 'T4']], ['Family lounge', ['F1', 'F2']]];
for (const [area, labels] of tablePlan) {
  for (const label of labels) {
    await http('POST', `/branches/${branchId}/tables`, { ...T, body: { areaId: areas[area], label, seats: area === 'Family lounge' ? 8 : 4 } });
  }
}
const floor = (await http('GET', `/branches/${branchId}/floor`, T)).body;
const qr = (label) => floor.tables.find((t) => t.label === label).qrToken;

// ------------------------------------------------------------------ staff
const staff = {};
for (const [role, email, fullName] of [['chef', 'chef@spiceroute.demo', 'Bilal Ahmed'], ['waiter', 'waiter@spiceroute.demo', 'Sara Malik'], ['cashier', 'cashier@spiceroute.demo', 'Usman Tariq'], ['kitchen_manager', 'kitchen@spiceroute.demo', 'Hamza Ali']]) {
  const inv = await http('POST', '/staff', { ...T, body: { email, fullName, role, branchIds: [branchId] } });
  const token = new URL(inv.body.inviteUrl).searchParams.get('token');
  staff[role] = (await http('POST', '/auth/invites/accept', { body: { token, password: PASSWORD } })).body.accessToken;
}

// ------------------------------------------------------------------ live service: orders in every state
const line = (name, qty = 1, variant, opts = []) => {
  const m = byName[name];
  return {
    menuItemId: m.id, quantity: qty,
    variantId: variant ? m.variants.find((v) => v.name === variant).id : m.variants[0]?.id,
    optionIds: opts.map((o) => m.addOnGroups.flatMap((g) => g.options).find((x) => x.name === o).id),
  };
};
async function guestOrder(table, lines, note) {
  const join = await http('POST', '/public/sessions', { body: { qrToken: qr(table) } });
  const r = await http('POST', '/public/orders', { guest: join.body.guestToken, headers: { 'Idempotency-Key': randomUUID() }, body: { items: lines, note } });
  return { guest: join.body.guestToken, orderId: r.body.orderId };
}
const kitchen = async () => (await http('GET', `/branches/${branchId}/kitchen`, { token: staff.chef })).body.items;
const move = async (orderId, ...steps) => {
  for (const t of (await kitchen()).filter((k) => k.orderId === orderId)) {
    for (const s of steps) await http('POST', `/tickets/${t.id}/status`, { token: staff.chef, body: { status: s } });
  }
};

// Table 1: finished, paid and closed (feeds reports)
const o1 = await guestOrder('1', [line('Butter Chicken Karahi', 1, 'Full', ['Garlic naan']), line('Signature Mocktail Flight', 2)]);
await move(o1.orderId, 'accepted', 'preparing', 'ready');
await http('POST', `/orders/${o1.orderId}/serve`, { token: staff.waiter });
let q = (await http('GET', `/branches/${branchId}/cashier`, { token: staff.cashier })).body.items;
const s1 = q.find((x) => x.tableLabel === '1').sessionId;
const bill1 = (await http('POST', `/sessions/${s1}/bill`, { token: staff.cashier })).body;
await http('POST', `/bills/${bill1.id}/payments`, { token: staff.cashier, headers: { 'Idempotency-Key': randomUUID() }, body: { amount: bill1.total, tendered: String(Math.ceil(Number(bill1.total) / 500) * 500) } });
await http('POST', `/sessions/${s1}/close`, { token: staff.cashier });

// Table 2: served, bill requested
const o2 = await guestOrder('2', [line('Double Smash Burger', 2, undefined, ['Extra cheese', 'Loaded fries']), line('Sprinkle Donut Stack', 1)]);
await move(o2.orderId, 'accepted', 'preparing', 'ready');
await http('POST', `/orders/${o2.orderId}/serve`, { token: staff.waiter });
await http('POST', '/public/requests', { guest: o2.guest, body: { kind: 'bill' } });

// Table 3: ready to serve
const o3 = await guestOrder('3', [line('Chicken Tikka Boti', 1, '12 pieces', ['Butter naan']), line('Tikka Fire Pizza', 1, '12 inch')]);
await move(o3.orderId, 'accepted', 'preparing', 'ready');

// Table T1: preparing; T2: new with a note; F1: new + waiter called
const o4 = await guestOrder('T1', [line('Ribeye Steak Frites', 2, undefined, ['Medium rare']), line('Salmon Poke Bowl', 1)]);
await move(o4.orderId, 'accepted', 'preparing');
await guestOrder('T2', [line('Avocado Garden Bowl', 2, undefined, ['Halloumi']), line('Chilli Prawn Linguine', 1)], 'Celebrating a birthday 🎂');
const o6 = await guestOrder('F1', [line('Peshawari Chicken Pulao', 3), line('Classic Beef Burger', 2)]);
await http('POST', '/public/requests', { guest: o6.guest, body: { kind: 'waiter' } });

await seedDietAndAllergens(owner);
await seedPlatformBilling();

console.log(`
Demo restaurant "Spice Route" is ready.
  Staff app:    http://localhost:4201   (password for all accounts: ${PASSWORD})
    owner@spiceroute.demo · chef@spiceroute.demo · waiter@spiceroute.demo · cashier@spiceroute.demo · kitchen@spiceroute.demo
  Platform:     http://localhost:4202   (ops@dinecore.demo — use the demo link on the login page)
  Guest menu:   http://localhost:4200/t/${qr('4')}   (Table 4)
`);
