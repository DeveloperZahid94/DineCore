// k6 load test: guests browsing the menu and placing orders.
//   k6 run -e API=http://localhost:3000 -e QR=<qr token> tools/load/k6-guest-ordering.js
// Targets from the SRS: reads p95 < 500 ms, order submission p95 < 2 s, error rate < 1 %.
// NOTE: the API rate-limits table joins per IP (30 / 10 min) and orders per guest
// (20 / 10 min) — by design. Each virtual guest therefore joins ONCE; for bigger
// runs use k6 cloud / several load generators so traffic comes from many IPs.
import http from 'k6/http';
import { check, sleep } from 'k6';
import { uuidv4 } from 'https://jslib.k6.io/k6-utils/1.4.0/index.js';

const API = `${__ENV.API || 'http://localhost:3000'}/api/v1`;
const QR = __ENV.QR;

export const options = {
  scenarios: {
    guests: { executor: 'ramping-vus', stages: [{ duration: '30s', target: 25 }, { duration: '2m', target: 25 }, { duration: '15s', target: 0 }] },
  },
  thresholds: {
    'http_req_failed': ['rate<0.01'],
    'http_req_duration{kind:read}': ['p(95)<500'],
    'http_req_duration{kind:order}': ['p(95)<2000'],
  },
};

export function setup() {
  if (!QR) throw new Error('Pass -e QR=<table qr token> (see the Tables & QR page)');
}

let guest; // one guest token per virtual user

export default function () {
  if (!guest) {
    const join = http.post(`${API}/public/sessions`, JSON.stringify({ qrToken: QR }), { headers: { 'Content-Type': 'application/json' }, tags: { kind: 'order' } });
    check(join, { 'joined': (r) => r.status === 201 });
    guest = join.json('guestToken');
  }
  const h = { headers: { 'X-Guest-Token': guest } };

  const menu = http.get(`${API}/public/menu`, { ...h, tags: { kind: 'read' } });
  check(menu, { 'menu 200': (r) => r.status === 200 });
  const item = menu.json('items').find((i) => i.available && i.addOnGroups.every((g) => g.minSelect === 0));
  sleep(2);

  const order = http.post(
    `${API}/public/orders`,
    JSON.stringify({ items: [{ menuItemId: item.id, variantId: item.variants[0]?.id ?? null, quantity: 1 }] }),
    { headers: { ...h.headers, 'Content-Type': 'application/json', 'Idempotency-Key': uuidv4() }, tags: { kind: 'order' } },
  );
  check(order, { 'order accepted': (r) => r.status === 201 || r.status === 200 });

  for (let i = 0; i < 5; i++) {
    http.get(`${API}/public/session`, { ...h, tags: { kind: 'read' } });
    http.get(`${API}/public/menu`, { ...h, tags: { kind: 'read' } });
    sleep(6);
  }
}
