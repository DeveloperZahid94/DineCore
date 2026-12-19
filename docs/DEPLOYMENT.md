# Deployment & operations

## Topology

| Component | Image | Notes |
|---|---|---|
| API + realtime + outbox dispatcher | `deploy/docker/api.Dockerfile` | Node 24, non-root, read-only filesystem, media on a volume. One instance for the MVP. |
| Customer app (QR ordering) | `deploy/docker/web.Dockerfile --build-arg APP=customer-web` | nginx with a strict CSP; `API_ORIGIN` is injected at start |
| Staff app | `… APP=staff-web` | |
| Platform admin | `… APP=platform-admin` | Restrict by IP allow-list or VPN at the proxy |
| PostgreSQL 18 | managed service recommended | Point-in-time recovery on, daily snapshots |

`deploy/docker-compose.prod.yml` is a single-host reference. Put a TLS proxy in front (Caddy, nginx or a cloud load balancer):

```
api.example.com   -> api:3000      (also /realtime websockets and /media)
order.example.com -> customer:8080
app.example.com   -> staff:8080
admin.example.com -> platform:8080 (IP-restricted)
```

All four hosts must share the same registrable domain (`example.com`), so the `SameSite=Strict` refresh cookie works.

## Render + Neon (free plan)

`render.yaml` describes three static sites and the API; the database is a Neon project. On every push to `main`, GitHub Actions runs all tests, then applies the migrations to Neon (job `production-database`). Render deploys only after every check has passed.

Because `onrender.com` addresses count as separate sites, each app sends `/api` and `/media` through its own address (Render rewrites), which keeps the `SameSite=Strict` cookie working. Websockets connect to the API directly.

**First time**

1. Neon: create an empty project (PostgreSQL 18, in the same region as `render.yaml`) and copy its connection string.
2. `node tools/deploy/neon-setup.mjs` creates the roles and the production keys. The values go to `var/deploy/` (git-ignored).
3. GitHub → Settings → Secrets and variables → Actions: add `NEON_DATABASE_MIGRATION_URL`.
4. Push to `main` and wait until all checks are green.
5. Render → New → Blueprint: pick the repository and paste the values it asks for.
6. `node --env-file=var/deploy/production.env tools/platform/create-admin.mjs --email you@example.com --name "Your Name"`
7. `node tools/deploy/check.mjs` checks the live system from outside.

**Added later: the SQL editor.** It uses its own restricted database role. Projects prepared before it existed need that role once, before the release is pushed: `node tools/deploy/neon-setup.mjs --add-sql-role` (asks for the `neondb_owner` connection string). Without it the migration stops and nothing is deployed.

**Email.** Render's free plan blocks SMTP ports 25, 465 and 587. Use a provider that offers port 2525, for example `SMTP_URL=smtp://LOGIN:KEY@smtp-relay.brevo.com:2525?requireTLS=true` (write `@` in the login as `%40`). Without email, staff invitations and password resets are not delivered.

**Limits of the free plans.** The API sleeps after 15 minutes without visitors and takes about a minute to wake. Uploaded photos are lost whenever it restarts or sleeps, until media moves to object storage. Neon allows 100 compute hours a month, so do not add an uptime pinger that keeps the API awake.

## Configuration (`.env.production`, never committed)

| Variable | Required | Purpose |
|---|---|---|
| `DATABASE_URL` | yes | `dinecore_app` connection: **execute-only** role |
| `JWT_PRIVATE_KEY` / `JWT_PUBLIC_KEY` | yes | Ed25519 pair (`npm run keys:generate`). Rotate by deploying a new pair; users sign in again. |
| `CORS_ORIGINS` | yes | Exact app origins, comma-separated |
| `PUBLIC_ORDER_URL` | yes | e.g. `https://order.example.com` (QR links) |
| `STAFF_APP_URL` | yes | e.g. `https://app.example.com` (emails) |
| `SMTP_URL`, `MAIL_FROM` | yes | Transactional email |
| `TRUST_PROXY` | yes behind a proxy | Number of proxies, so client IPs and rate limits are correct |
| `PLATFORM_MFA_KEY` | to enable the platform admin | 32-byte base64 (`npm run keys:mfa`). Encrypts restaurants' email and WhatsApp secrets. **Losing it means entering those again.** |
| `ANTHROPIC_API_KEY` | optional | Enables AI (concierge, menu writer). `AI_MODEL` defaults to `claude-opus-5-5`. |
| `DATABASE_MIGRATION_URL` | optional, leave out with a pipeline | `dinecore_owner` connection. Only with it can the platform console **apply** migrations; without it the Migrations screen is view only. Anyone who takes over a server that has it can change every table. |
| `MEDIA_DIR` | optional | Defaults to `/data/media` in the image |

Store secrets in your platform's secret manager and inject them as environment variables.

## First deployment

1. Create the database. Run `db/bootstrap/00_roles.sql` once as superuser with strong `owner_password` and `app_password`.
2. Apply the schema: `DATABASE_MIGRATION_URL=… npm run db:migrate` (or run the `migrate` service in the compose file). The SQL can also be run by hand: see `db/README.md`.
3. Start the API and the three web containers.
4. Create the first platform admin **on a trusted machine**:
   `npm run platform:create-admin -- --email ops@example.com --name "Ops"`. Store the password immediately; it is shown only once.
5. Smoke test, read-only: `API=https://api.example.com SITES=https://order.example.com,https://app.example.com,https://admin.example.com node tools/deploy/check.mjs`. Never point `npm run test:api` at production: it creates platform admins, restaurants and payments, and rewrites migration bookkeeping (it refuses a non-local `API_URL`).

## Releases

* CI (`.github/workflows/ci.yml`) runs the SQL security tests, unit tests, builds, the API end-to-end suite, cross-browser end-to-end tests, secret scanning and dependency audit, then builds all images.
* **Migrations are forward-only.** Never edit an applied `V###` file. Function and seed files (`R__*`) are re-applied whenever their content changes.
* Order: run migrations, then roll out the API, then the web apps. Design migrations to be backward compatible with the previous API version (expand, then contract).
* **Rollback:** redeploy the previous image tags. Function files are idempotent, so re-run `db:migrate` from the previous commit to restore the previous function versions. Undo a table migration only with a new migration.

* **Migrations screen** (platform console) shows what is applied on this database. The pipeline, the command line and the screen share one runner: one run at a time, each file in its own transaction, gives up after 10 seconds if a table is busy, and refuses to run as a superuser. The screen also refuses when the database is newer than the server, so an old server cannot put old functions back.

## Backups & restore (targets: RPO 24 h, RTO 4 h)

* Managed PostgreSQL: enable automated daily snapshots **and** point-in-time recovery (WAL archiving). Keep at least 14 days.
* Self-hosted: run nightly `pg_dump -Fc -d dinecore -f dinecore-$(date +%F).dump` as superuser, with encrypted off-site copies.
* The media volume (`/data/media`) needs its own daily backup, or move it to S3/R2 with versioning.
* **Restore drill, monthly:** restore the latest dump into a scratch database, run `npm run db:status` (it should report nothing pending) and `npm run db:test`, then start an API against it and run `npm run test:api`. Record how long it took. Give that API its own empty `MEDIA_DIR`, never production's (see below).

## Photos and 3D models

* **Storage limit per plan.** Each plan has a photo storage limit (Plans tab, default 500 MB). An upload that would pass it is refused with a message telling staff to ask for unused photos to be cleared or for a bigger plan. Existing files are never removed by lowering a limit.
* **Clean-up of unused files.** Uploads are saved before the form is, so replaced photos and unsaved forms leave files nothing uses.
  * One restaurant: open it in the console → **Photos** → *Check for unused files* (deletes nothing), then *Delete…* with your password. Nothing is deleted if the count changed since the check.
  * Every restaurant, once a day: **Backups** → *Automatic photo clean-up*: **Off**, **Report only** (the default: the API logs what it would delete) or **On**. Start with Report only, read the `Media clean-up` log lines for a few days, then switch it on.
* **Never deleted:** a file a dish (also an archived one), a payment QR code or a logo points to, in any restaurant; a file a stored backup mentions; a file younger than 24 hours; any file not named the way the API names uploads. The automatic run also skips a restaurant that would lose more than half its files (more than 20), and never deletes the folder of a restaurant that is missing from the database: both are logged for a person to look at.
* Each clean-up that deleted something is in the restaurant's audit log (`platform.media_cleanup`).
* **An API must only ever use the media folder of its own database.** Pointed at another database (a restore drill, a staging copy), its clean-up would see files as unused. The safeguards above limit what it could do, but give every such API its own `MEDIA_DIR`.
* A new database column that holds a `/media/` URL must be added to `plat._media_in_use` (`db/functions/R__85_platform_media.sql`); `db/tests/T033` fails until it is.

## Monitoring

* `GET /health` (liveness) and `GET /ready` (database reachable) are for the load balancer.
* Logs are structured JSON (pino) with a `requestId` that is also returned in the `X-Request-Id` header and in every error body. Headers and credentials are never logged.
* Alert on: 5xx rate, `/ready` failures, outbox lag (`SELECT count(*) FROM core.outbox_events WHERE published_at IS NULL AND created_at < now() - interval '1 minute'`), database CPU and connections, and failed-login spikes (audit actions `auth.login_failed` and `platform.login_failed`).

## Load testing

`k6 run -e API=https://api.example.com -e QR=<table token> tools/load/k6-guest-ordering.js` checks the targets in the SRS: reads p95 < 500 ms, orders p95 < 2 s, errors < 1 %. Rate limits are per IP by design, so use several load generators for large runs.

## Scaling beyond one API instance

1. Add the Socket.IO Redis or Postgres adapter, so events reach sockets on every instance.
2. Keep the outbox dispatcher on all instances. `FOR UPDATE SKIP LOCKED` already makes concurrent dispatchers safe.
3. Move the rate-limit store to Redis, and media to object storage (`MediaStore` is the only class to swap).
