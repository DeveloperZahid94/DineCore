# DineCore — working notes for Claude

Read `docs/ARCHITECTURE.md` (decisions) and `db/README.md` (database rules) before changing structure.

## Non-negotiables

- **Database CRUD goes through stored functions only.** New tables go in a new `db/migrations/V###__*.sql` (never edit an applied one). New functions go in `db/functions/R__*.sql`, following the checklist in `db/README.md` (permission → branch scope → version check → audit; `SET search_path`; `SET LOCAL ROLE dinecore_exec` for `app.*`). Add every new file to `db/run_all.sql`.
- The API never builds SQL against tables. It calls `app.*` / `sys.*` functions through `Database.tenant()` / `Database.system()`.
- Tenant and user context comes **only** from the verified JWT (`tenantContext(req)`). Never take a tenant or branch ID from the request as proof of access.
- Every new `app` function needs a case in `db/tests/` proving cross-tenant access fails.
- Money: decimal strings on the wire, `toMinor()` / `formatMoney()` from `@dinecore/domain` in TS, never float arithmetic.
- Request and response shapes live in `libs/shared/contracts` (Zod) and are shared by API and web.
- UI: use the design tokens in `libs/web/ui/src/styles/_tokens.scss` (no hard-coded colours), keep 44 px touch targets, and respect `prefers-reduced-motion`.

## Commands

- `npx nx run-many -t lint test typecheck build`: must stay green
- `npm run db:migrate` / `npm run db:test`: Postgres runs in Docker on **localhost:5433** (5432 is taken by a local install)
- `npx nx e2e customer-web-e2e -- --project=chromium --project=mobile-chrome`
- Run Nx tasks through `npx nx …`, not the underlying tools.
