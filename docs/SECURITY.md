# Security overview

DineCore holds the data of many independent restaurants, so tenant isolation and money integrity come first. Each control below names the test that proves it.

## Threats → controls → proof

| Threat | Control | Proven by |
|---|---|---|
| Tenant A reads or changes tenant B's data | Tenant comes only from the verified JWT. All data access goes through DB functions that check permission and branch. RLS on every tenant table. Composite `(tenant_id, id)` foreign keys. Cross-tenant ids return **404**, so nothing leaks about whether they exist | `db/tests/T001` #7–10, `T002` #32–36, `tools/e2e/api-flow.mjs` (isolation) |
| SQL injection | The API role (`dinecore_app`) can **only execute functions**: no table access, no temp tables. All values are bind parameters | `T001` #1–2 |
| Branch staff reach other branches | `core.assert_branch` in every branch-scoped function; socket rooms are assigned by the server from the token | `T002`, API e2e (socket cannot join a foreign branch) |
| Privilege escalation | Permission-based checks in the DB. Rank rule: you may only manage roles below yours, nobody can create an owner, and no one can change their own role or status | `T002` #3–5 |
| Credential stuffing / brute force | Argon2id (64 MiB). Lockout after 5 failures (15 min; 30 min for platform). Per-IP rate limits. Identical errors and timing for unknown emails | `T001` #15, API e2e |
| Stolen refresh token | Opaque tokens, SHA-256 hashed at rest, httpOnly + SameSite=Strict cookie scoped to `/api/v1/auth`. Rotated on every use; **reuse revokes the family** | `T001` #14, API e2e |
| CSRF | Cookie endpoints require an allow-listed `Origin` and the `X-Dinecore-Client` header. Everything else uses Bearer tokens | API e2e (refresh without header → 403) |
| XSS | Angular auto-escaping. Strict CSP: `script-src 'self'`, no inline scripts, no third-party scripts. Access tokens kept in memory only. Media served with `default-src 'none'` and `nosniff` | Container check (zero CSP violations) |
| Price manipulation | Prices, totals, tax and service are calculated **only in the database** from the live menu. Client price fields are ignored | `T002` #11, API e2e |
| Duplicate orders / payments | Unique `(tenant_id, idempotency_key)` on orders and payments; the same key returns the same result | `T002` #12, #22; API e2e |
| Remote prank orders from a photographed QR | 256-bit QR tokens, revocable and regenerable. Per-branch "waiter confirms first order" switch (held tickets stay out of the kitchen). Join and order rate limits. Sessions end when the table is closed | `T002` #28–31 |
| Malicious uploads | Type checked by magic bytes, never filename or MIME. Images re-encoded with sharp (strips EXIF and payloads). Size limits. Random names under a per-tenant folder | API e2e (text file posing as PNG → 415) |
| Financial record tampering | No `DELETE` for the app. Payments are immutable (trigger); reversals are append-only with a required reason. Audit log is append-only (trigger, even for the owner) | `T002`, triggers in `V002`/`V004` |
| Platform admin compromise | Separate realm and token audience; generated 144-bit password; lockout (no second factor, by the owner's decision of 2026-12-17); every action audited with a reason. Platform console should sit behind an IP allow-list | API e2e (wrong password rejected; tokens not interchangeable) |
| Misuse of the platform SQL editor | Statements run as `dinecore_sql`: no DDL, no INSERT, no secrets, history and payments read-only; reads in a READ ONLY transaction; writes need a preview, the same row count and the password again; before-images in `sql_changes`; all statements audited. It still reads every restaurant, so it is only as safe as the admin password | `T021`, API e2e |
| Structure changed through the web | The API's login has no DDL. The console applies only files shipped with the server, never SQL from a request, and only where the owner connection is configured (not on Render); needs the password and the exact list that was shown; recorded in `meta.migration_runs` and the audit log | `T022`, API e2e |
| A paused restaurant keeps working, or its debts become public | One gate in the API refuses every staff and guest request; the database refuses new guests and orders itself; guests get a neutral text, never the reason; pausing needs the password and is audited | `T023`, API e2e |
| A migration weakens a rule (table without RLS, open function) | Eight checks on the Migrations screen read the live database; the API e2e fails if one does not pass | API e2e |
| Temporary passwords leak | Generated server-side from a CSPRNG (~92 bits), shown once, stored only as Argon2id. They expire after 72 h and unlock **only** the change-password endpoint: the API, the socket server and the staff app all refuse other access (`password_change_required`). Changing it signs out every other session | `T003` #6, API e2e (temporary password unlocks nothing else) |
| Restaurant email-provider keys stolen from the DB | Brevo/SendGrid API keys and SMTP passwords are encrypted by the API (AES-256-GCM) with a key **derived by HKDF from `PLATFORM_MFA_KEY`** for this purpose only, so the database never holds them in clear text. They are write-only: no endpoint returns them, only the last 4 characters. Platform tables are unreachable for the API role | `T003` #1, API e2e (secret never returned) |
| Cancelled restaurant keeps working | Closing a restaurant (cancellation or status "closed") revokes all staff sessions; sign-in and refresh are refused (`membership_ended`) | API e2e (cancelled restaurant cannot sign in) |
| WhatsApp messages without consent / spam | A message is queued only inside the business transaction, only when the restaurant switched that kind on **and** the number has an active opt-in; consent is checked again at send time. Guests tick an unticked box (the exact wording is stored, append-only, in `consent_events`); staff tick "guest agreed" for bookings and are recorded as the actor. Every message carries a stop link (GET shows a page, only POST unsubscribes, so link previews can't). At most 8 numbers per table; opt-in rate-limited. Transactional only: no marketing | `T006` #6–8, #14–22, API e2e (WhatsApp) |
| WhatsApp tokens stolen from the DB / phone numbers leaked | Meta / Twilio tokens are encrypted by the API (AES-256-GCM, HKDF key for `whatsapp-secrets`), write-only, last 4 shown. Logs and screens show `…1234` only. Numbers are cleared from tables a day after the visit, from bookings 7 days after, and from the message log after 30 days | `T006` #2, #9; API e2e (token never returned) |
| AI misuse / prompt injection | Key held server-side only. Guest text is treated as data. Structured output validated by Zod. Recommendations filtered to real, available menu ids. Per-guest rate limits | `ai.service.ts` |

## Operational rules

* Never log credentials: headers are not logged at all, and error bodies never contain SQL or stack traces.
* Platform-admin creation is a CLI action on a trusted machine (`tools/platform/create-admin.mjs`). The API role cannot create admins.
* Rotating `PLATFORM_MFA_KEY` makes restaurant email keys **and** WhatsApp tokens unreadable: re-enter provider keys after a rotation.
* Only platform admins can set a restaurant's SMTP host. In production, restrict the API's outbound traffic to the email providers you use.
* Secrets come from environment variables or a secret manager. `.env` is git-ignored and CI scans for secrets (gitleaks).
* Dependencies: `npm audit --omit=dev --audit-level=high` runs in CI. npm install scripts are deny-by-default: `allowScripts` in `package.json`, enforced by npm 12 (installed in CI), and `--ignore-scripts` in every container and Render build.

## Known gaps / next steps

* MFA for restaurant owners (TOTP, optional) is not built yet. Platform admins sign in with a password only.
* Kitchen screens sign in as a chef. Paired, revocable device tokens are planned for v1.1.
* WhatsApp: replying "STOP" in WhatsApp is not processed yet (needs an inbound webhook); guests stop via the link in every message or the guest app. Delivery receipts (delivered / read) are not tracked yet.
* Access tokens stay valid for up to 15 minutes after a user is disabled. Refresh is blocked immediately.
* Single-item cancellation (whole orders only today).
* Platform billing records payments you received manually; there is no card gateway yet (planned: Stripe). Invoices are full-payment only.
* Password-reset emails that users request themselves still come from DineCore's mail server, not the restaurant's provider.
* An external penetration test before the first paying pilot is recommended.
