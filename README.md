# DineCore

Multi-tenant SaaS restaurant platform. Guests scan a table QR code, browse a 3D/AR-capable menu with an AI concierge, and order from their phones. Tickets reach the right kitchen station in real time. Waiters serve, cashiers bill and take cash, and owners manage everything from one console.

| | |
|---|---|
| Frontend | Angular 22 (standalone, signals, zoneless), Nx monorepo, custom design system |
| Backend | Node 24, Express 5, TypeScript strict, Zod, Socket.IO |
| Database | PostgreSQL 18. **All data access through stored functions**, Row-Level Security, transactional outbox |
| Auth | Argon2id, EdDSA JWT (15 min, in memory), rotating refresh cookies with reuse detection, TOTP for platform admins |
| AI | Claude (server-side only): menu concierge and menu copywriter |
| 3D / AR | `@google/model-viewer`, lazy-loaded |
| Quality | SQL security tests, 50-check API e2e, Playwright (Chrome, Firefox, Safari, mobile), gitleaks, npm audit |

## Quick start

New here? Follow the step-by-step **[User guide](docs/USER-GUIDE.md)**.

```bash
npm install
npm run setup                        # creates .env with random passwords and keys
docker compose up -d --wait          # Postgres :5433 + Mailpit (emails) :8026
npm run db:migrate
npm run dev                          # API :3000 · guest :4200 · staff :4201 · platform :4202
npm run seed:demo                    # (second terminal) demo restaurant "Spice Route"
```

**Demo accounts** (after `npm run seed:demo`, password `demo-password-123`):
`owner@spiceroute.demo`, `chef@spiceroute.demo`, `waiter@spiceroute.demo`, `cashier@spiceroute.demo`, `kitchen@spiceroute.demo`.

**Platform admin:** `npm run platform:create-admin -- --email you@example.com --name "Your Name"` prints a one-time password and a TOTP secret. Add the secret to an authenticator app.

**AI features:** set `ANTHROPIC_API_KEY` in `.env` (or sign in with `ant auth login` and set `AI_ENABLED=true`). Without it the concierge falls back to on-device suggestions.

**Demo without a backend:** http://localhost:4200/demo

## What each role sees

| Role | Home | Can do |
|---|---|---|
| Guest | QR menu | Browse (photos, 3D/AR), AI concierge, order, track live, call waiter, request bill |
| Chef / kitchen manager | Kitchen display | Station-filtered tickets, tick items, bump, recall, sound alerts |
| Waiter | Floor | Table map, confirm first orders, serve, answer requests, take orders |
| Cashier | Cashier | Bills with tax and service, cash with change, receipts, close tables |
| Owner / admin / manager | Dashboard | Menu with AI copy and media, tables and QR printing, staff, settings, reports, audit |
| Platform admin | Console | Restaurants, usage vs plan, suspend/reactivate, plans, admin audit |

## Layout

```
apps/        api · customer-web · staff-web · platform-admin · customer-web-e2e
libs/        shared/contracts (Zod) · shared/domain (money) · web/ui (design system) · web/core (auth, API, realtime)
db/          SQL source of truth, runnable by hand (see db/README.md)
deploy/      Dockerfiles, nginx CSP config, production compose reference
tools/       db runner & SQL tests · API e2e · demo seed · platform admin CLI · k6 load test
docs/        ARCHITECTURE.md · DEPLOYMENT.md · SECURITY.md
```

## Tests

```bash
npx nx run-many -t lint test typecheck build        # everything static
npm run db:test                                     # SQL security & business rules (as the API role)
npm run test:api                                    # 50 end-to-end API checks (API must be running)
npx nx e2e customer-web-e2e                         # browser tests
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/SECURITY.md](docs/SECURITY.md) and [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).
