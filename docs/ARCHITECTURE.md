# DineCore — Architecture & Roadmap

This is the original product plan as revised by the architecture review. Decisions are listed with their reasons so they can be challenged deliberately rather than drift.

## Key decisions

| #   | Decision                                                                                                                            | Why                                                                                                                                    |
| --- | ----------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **3 Angular apps**: `customer-web`, `staff-web` (admin, kitchen, waiter, cashier as role-guarded lazy areas), `platform-admin`      | Staff roles share auth, layout and realtime. The customer app stays small and public-only. Platform admin is a separate security realm |
| 2   | **One Nx monorepo** including the API; shared Zod contracts                                                                         | One schema validates the API, types the forms and documents the endpoints                                                              |
| 3   | **SQL-first database; all CRUD in stored functions** (`db/`). No ORM; the API uses `pg`                                             | Business rules sit next to the data. The API role can **only execute functions**, so even an injection bug can't read tables           |
| 4   | **Tenant isolation in 3 layers**: verified-JWT context → function checks → PostgreSQL RLS + composite `(tenant_id, id)` FKs         | A bug in one layer does not leak data. Proven by `db/tests`                                                                            |
| 5   | **One tenant = one restaurant**; a staff user belongs to one tenant                                                                 | Removes a whole table and a class of authorization bugs                                                                                |
| 6   | **Fixed system roles mapped to permission codes**; custom roles in v2                                                               | Checks are permission-based, so adding custom roles later needs no rewrite                                                             |
| 6a  | **Per-person pages narrow the role** (V038 `users.pages`, `core.page_allows`)                                                       | `has_permission` and the token's claims keep a permission only if a chosen page needs it; NULL = whole role. Removing a page takes effect at once in the database; adding one reaches the token's permission list at the next refresh |
| 7   | Idempotency via **unique `(tenant_id, idempotency_key)` on orders and payments**                                                    | The database guarantees no duplicate orders or payments                                                                                |
| 8   | **PostgreSQL only** for MVP (pg-boss jobs, outbox via `FOR UPDATE SKIP LOCKED`); Redis only once there's more than one API instance | Fewer moving parts to run, secure and back up                                                                                          |
| 9   | Order status is **derived** from per-station kitchen tickets with item-level status                                                 | Handles partial readiness and multi-station orders cleanly                                                                             |
| 10  | Money: `NUMERIC(12,2)` in the DB, decimal strings on the wire, integer minor units in TS                                            | No floating-point errors. The server is authoritative for every price                                                                  |
| 11  | Branch IANA timezone; reports use the branch-local day                                                                              | "Daily sales" means the restaurant's day, not the UTC day                                                                              |
| 12  | **AI only on the server** (Claude via the API) with outputs constrained to real menu item IDs                                       | The API key never reaches the browser, and the AI can't invent dishes or prices                                                        |
| 13  | **3D/AR** via `model-viewer`, lazy-loaded; optional `.glb` per item (target < 2 MB, Draco/meshopt + KTX2)                           | Premium where a model exists, with zero cost on first load (67 kB initial transfer)                                                    |

## Security baseline (OWASP ASVS L2 as Definition of Done)

- **Passwords:** Argon2id. Lockout after 5 failures for 15 minutes. Uniform timing and messages for unknown emails.
- **Tokens:** EdDSA JWT access tokens (15 min, held in memory only). Refresh tokens are opaque, SHA-256-hashed in the DB, kept in an httpOnly `SameSite=Strict` cookie scoped to `/api/v1/auth`, **rotated on every use with reuse detection** (a replay revokes the family).
- **Sessions:** a refresh-token family is one sign-in; its id rides in the access token (`sid`). The API checks it on every request (cached 15 s, and told at once through the outbox event `auth.session_ended`), so a device signed out elsewhere stops immediately rather than when its token expires. Restaurants choose one device at a time per person (a second sign-in must confirm `replace`) and an idle limit (the app asks "Are you still there?"; a refresh after a longer silence is refused). The rules live in `tenants.settings` (`oneDevice`, `idleMinutes`). Every staff token must carry its `sid`; a token without one is refused, and `/auth/change-password` (outside `authenticate`) makes the same check. Platform admins work the same way (V036): a sign-in is a family of `platform_sessions`, the platform token carries its `sid`, and every platform request checks `sys.platform_session_state`, so signing out or changing the password stops old tokens at once. A replayed platform refresh token ends every session of that admin only while its sign-in is still open; a token from a signed-out sign-in is simply refused. In the browser, signing out in one tab signs out the app's other tabs (BroadcastChannel). `apps/api/src/route-security.spec.ts` calls every API route without a sign-in, and with forged or wrong-realm tokens: everything outside the public list must answer 401 without reaching the database.
- **Restaurant themes:** `tenants.settings.theme` names one of the themes in `RESTAURANT_THEMES` (shared contracts). The CSS lives in `libs/web/ui/src/styles/_palettes.scss`: each theme sets a few `--dc-p-*` seed colours on `<html>` (`.dc-palette-<id>`), and the design tokens read them with the default theme (Ember) as their fallback. Blocks that re-declare the tokens (`.dc-theme-dark`, `.dc-theme-light`) read the seeds again, so dark areas (the kitchen display, sign-in) and light mode follow the theme. `brand_color`, an accent colour of the restaurant's own, overrides only `--dc-p-brand`. Only the platform sets the look (`plat.tenant_theme_set`, on onboarding or from the restaurant's Look tab); `app.tenant_update` no longer takes a theme or colour, and staff Settings shows it read-only. The database checks only the id's format; unknown ids fall back to the default.
- **Online payment (scan to pay):** V037 / R__66. The restaurant's ways to pay (`core.pay_options`) each land in a bank or wallet money account. Their QR picture must be one of the restaurant's own uploads (`/media/<tenant>/…webp`, saved lossless with `?purpose=qr`). Tables opt in (`tables.online_pay_allowed`). A guest's "I've paid" is a `core.payment_claims` row; its amount is computed by the server (bill or own split share), and only one claim per bill is pending at a time. `app.payment_claim_confirm` (payment.record) records it through `app._payment_record`, with the claim id as idempotency key, so balances and reports treat it like any bank or wallet payment. Nothing is ever paid on the guest's word. Events: `payment.claimed` and `payment.claim.decided` go to staff and to the table's guests.
- **Deleting a restaurant:** the one place rows are really deleted (R__84). `plat.tenant_delete_start` takes the backup (`plat._backup_doc`), closes the restaurant and notes the row count. The API adds its photos (backup format version 2), sends the file and notes the file's SHA-256. `plat.tenant_delete_finish` deletes only when the browser sends that same SHA-256 back and the row count is unchanged. The append-only triggers allow the delete only when it runs as the tables' owner, for the restaurant named in `dinecore.tenant_rewrite` (V035). `plat.tenant_restore` takes the file back: one restaurant's own tables and rows only, parents first, columns matched by name.
- **CSRF** on cookie endpoints: Origin allow-list plus a custom header (`X-Dinecore-Client`).
- helmet, strict CORS, a 100 kB body limit, global and credential rate limits, Zod validation that strips unknown keys (no mass assignment).
- Errors return a stable `{ error: { code, message, requestId } }`. No stack traces or SQL leak to clients, and logs never include headers or credentials.
- **Pending:** MFA (TOTP) for owners and platform admins, an IP allow-list for platform admin, CSP for the web apps, an upload pipeline (presigned URLs, magic-byte checks, `sharp` re-encode).

## Roadmap

| Phase | Scope | Status |
|---|---|---|
| 0 Foundation | Nx, 3 apps + API, shared libs, Docker, DB runner, CI | ✅ Done |
| 1 Identity & tenancy | Register, login, refresh rotation with reuse detection, logout, password reset by email, staff invitations, roles and rank rules, RLS, isolation tests | ✅ Done |
| 2 Restaurant setup | Branches and billing settings, dining areas, tables, revocable QR codes with a printable sheet, kitchen stations, menu (categories, variants, add-ons, photos, 3D models, per-branch sold-out) | ✅ Done |
| 3 Ordering core | QR → table session → live menu → idempotent orders with server-side pricing and snapshots → per-station tickets → transactional outbox → Socket.IO; anti-prank confirmation; Claude AI concierge | ✅ Done |
| 4 Service & billing | Kitchen display, waiter floor, service requests, bills (locked, versioned), idempotent cash payments, reversals, receipts, session close | ✅ Done |
| 5 Insights & platform | Dashboard, reports in branch-local dates, AI menu writer, audit log, platform admin, suspension, plans | ✅ Done |
| 6 Hardening | CSP-locked containers, CI (SQL tests, API e2e, cross-browser e2e, gitleaks, audit), k6 script, deployment and security docs | ✅ Done · ⏳ penetration test, restore drill and pilot restaurant (operational) |

### Planned for v1.1
* Paired kitchen and waiter devices (revocable device tokens instead of personal sign-ins)
* Optional TOTP for restaurant owners and platform admins
* Single-item cancellation and partial refunds
* ESC/POS kitchen and receipt printers
* Socket.IO adapter and Redis rate-limit store for more than one API instance

## Open product questions

1. **Remote prank orders:** should a waiter confirm the first order of each table session? (Proposed: a per-branch setting.)
2. Currency and locale defaults for the first pilot market.
3. Printer support (ESC/POS kitchen and receipt printers): v1.1?
