# DineCore — Getting started

This guide takes you from a fresh copy of the project to a working restaurant on your own computer: guests ordering from a QR menu, a live kitchen screen, waiters, a cashier and the owner's dashboard.

Allow about 15 minutes the first time and 1 minute after that.

---

## 1. What you need

| Tool | Version | Check with | Get it |
|---|---|---|---|
| Node.js | 24 or newer | `node -v` | https://nodejs.org |
| Docker Desktop | any recent | `docker -v` (it must be **running**) | https://www.docker.com/products/docker-desktop |
| Git | any | `git --version` | https://git-scm.com |

The project uses these ports on your computer. Close anything else using them:

| Port | Used by |
|---|---|
| 5433 | Database (PostgreSQL in Docker) |
| 1026, 8026 | Email catcher (Mailpit) |
| 3000 | API |
| 4200, 4201, 4202 | Guest app, staff app, platform admin |

All commands below are typed in a terminal opened in the project folder (`DineCore`). They work in PowerShell, Command Prompt, Git Bash and macOS/Linux terminals.

---

## 2. First-time setup (once)

```bash
# 1. Install the dependencies
npm install

# 2. Create your local settings file (.env) with random passwords and keys
npm run setup

# 3. Start the database and the email catcher
docker compose up -d --wait

# 4. Create the database tables and procedures
npm run db:migrate

# 5. (Optional) Run the database security tests (they should report PASS)
npm run db:test
```

During `npm install` you may see warnings saying **"install-scripts blocked"**. That's expected: the project only allows trusted packages to run install scripts.

---

## 3. Start DineCore (every day)

```bash
docker compose up -d --wait     # if the database isn't already running
npm run dev                     # starts the API and all three apps
```

Wait until the terminal stops printing (about 30–60 seconds the first time), then open:

| App | Address | Who uses it |
|---|---|---|
| **Staff app** | http://localhost:4201 | Owner, manager, chef, waiter, cashier |
| **Guest app** | http://localhost:4200 | Diners (normally opened by scanning a table QR code) |
| **Platform admin** | http://localhost:4202 | You, as the DineCore operator |
| Emails (invites, password resets) | http://localhost:8026 | Shows every email the system "sends" |

To stop, press **Ctrl + C** in the terminal. The database keeps running in Docker; stop it with `docker compose stop`.

> Prefer separate terminals? Use `npm run dev:api`, `npm run dev:staff`, `npm run dev:customer` and `npm run dev:platform` instead of `npm run dev`.

---

## 4. Load the demo restaurant

With DineCore running (step 3), open a **second terminal** and run:

```bash
npm run seed:demo
```

This creates **"Spice Route"**: 12 dishes with photos (one with a 3D model), 3 kitchen stations, 12 tables with QR codes, staff accounts, and orders in every state (new, cooking, ready, waiting for the bill).

It prints a link for Table 4. Open it to see the menu as a guest.

**Demo accounts** (password for all: `demo-password-123`):

| Email | Role | Opens on |
|---|---|---|
| owner@spiceroute.demo | Owner | Dashboard (everything) |
| chef@spiceroute.demo | Chef | Kitchen display |
| kitchen@spiceroute.demo | Kitchen manager | Kitchen display |
| waiter@spiceroute.demo | Waiter | Floor (tables) |
| cashier@spiceroute.demo | Cashier | Cashier |

The seed also sets up **platform billing demo data**: Spice Route moves to the Growth plan with an unpaid invoice, and a second restaurant, **Harbour Grill**, is onboarded the way the platform admin would do it. The seed prints Harbour Grill's **temporary password** (`owner@harbourgrill.demo`). Sign in with it at http://localhost:4201 and you'll be asked to choose your own password first.

Running the seed again is safe: if the demo exists, it just tells you so.

**One-click demo sign-in (development only).** The staff login page has a **Demo accounts** box at the bottom. Click a role (Owner, Chef, Kitchen manager, Waiter, Cashier) to fill in the email and password, then press **Sign in**. The platform admin login has a **Fill in demo admin** button that fills in the email, password and the current 6-digit code for `ops@dinecore.demo`.

These shortcuts appear only when running with `npm run dev`. Production builds remove them and the demo passwords completely.

> **Tip:** to be several people at once, use different browsers or a private window for each account (for example owner in Chrome, chef in a private Chrome window, guest in Edge).

---

## 5. Try a complete order (5 minutes)

1. **Guest orders.** Sign in to the staff app as the **owner**, go to **Tables & QR**, and open the QR link of a free table (for example table 5). The menu opens. Pick a dish, choose a size and extras, then **Add to order → Send to kitchen**.
2. **Kitchen cooks.** In another window, sign in as the **chef**. The ticket appears within a second. Tap **Accept**, then **Start**, then tick each item or press **Ready**. Turn on the 🔔 sound switch to hear new orders.
3. **Guest follows along.** On the guest screen, tap the table pill at the top (**My orders**). The progress bar moves live: Sent → Accepted → Preparing → Ready.
4. **Waiter serves.** Sign in as the **waiter**. Under **Ready to serve**, tap **Serve**.
5. **Guest asks for the bill.** In **My orders**, tap **Request bill**.
6. **Cashier gets paid.** Sign in as the **cashier**. The table is at the top of the queue. **Generate bill** (tax and service are added automatically), enter the cash received (the change is calculated for you), **Record payment**, **Print receipt**, then **Close table**.
7. **Owner sees the numbers.** As the **owner**, open **Dashboard** and **Reports**.

---

## 6. Set up your own restaurant

1. Open http://localhost:4201 and choose **Create your restaurant**.
2. **Menu:** create categories, then dishes. Upload a photo (JPEG/PNG/WebP) and optionally a 3D model (`.glb`). Add sizes (variants) and extras (add-ons). **✦ Write with AI** drafts the description (needs AI, see section 8).
3. **Settings → Billing & service:** set your tax %, service charge %, and whether prices include tax.
   - Turn on **"Waiter confirms the first order"** if you're worried about people ordering from a photo of a QR code.
4. **Tables & QR:** add dining areas and tables, then **Print QR cards** and place one on each table.
5. **Staff:** invite your team by email. Invitation emails appear at http://localhost:8026; the link is also shown on screen in development.

Your new restaurant starts on a 30-day trial plan (1 branch, 15 tables, 10 staff). The platform admin can change plans.

---

## 7. Platform admin (you, as the DineCore operator)

For testing you can skip this and use the **Fill in demo admin** button on the login page (it signs in as `ops@dinecore.demo`; `npm run seed:demo` creates it).

To create your own admin account, run this once:

```bash
node tools/platform/create-admin.mjs --email you@example.com --name "Your Name"
```

It prints a **password** and a **TOTP secret** once only. Add the secret to an authenticator app (Google Authenticator, Microsoft Authenticator, 1Password and so on), then sign in at http://localhost:4202 with your email, password and the 6-digit code.

### What the platform admin can do

| Tab | What it's for |
|---|---|
| **Overview** | Money owed to you: outstanding, **overdue**, due in the next 7 days, collected in the last 30 days, and monthly recurring revenue. Plus restaurants by membership status. |
| **Restaurants** | Every restaurant, its membership status and unpaid balance. **New restaurant** onboards a client (see below). Open a row to manage it. |
| **Billing** | Every invoice, filterable by overdue, due soon, open, paid or void. **Remind**, **Record payment** or **Void** each invoice. **Generate due invoices** bills everyone whose paid period ends soon; **Remind all overdue** emails every late payer. |
| **Plans** | Define memberships: name, monthly and yearly price, trial days, branch/table/staff limits and the feature list. Turn a plan off to stop offering it (current members keep it). |
| **Audit log** | Every platform action: who did it, when, from which IP, and why. |

**Onboard a restaurant.** On the Restaurants tab, click **New restaurant**. Fill in:
- the restaurant, its first branch and the owner's name and email;
- the plan and billing cycle.

DineCore then creates a **temporary password**, shows it once (with a **Copy message for client** button), and can email it to the owner. The temporary password:
- works for **72 hours**;
- unlocks nothing except the **Choose your own password** screen;
- stops working once the owner has chosen their own password.

**Reset a password on request.** Open the restaurant, go to **Users** and click **Reset password** next to the person. They get a new temporary password, the same way as above. All their devices are signed out.

**Memberships and payments.** In a restaurant's **Membership** section you can change its plan, billing cycle, billing email and *paid-through* date.
- **Generate invoice** bills the next period, with a due date.
- **Record payment** (bank transfer, card, cash, cheque…) marks the invoice paid and extends *paid through* to the end of that period.
- An unpaid invoice past its due date marks the member **past due**. This is a flag only; you decide whether to suspend them.
- DineCore doesn't take card payments itself yet. You record payments you've received.

**Cancel a membership.** Choose one of two options:
- **At the end of the paid period:** the restaurant keeps working until its paid-through date, then closes automatically.
- **Now:** the restaurant closes at once. Its staff are signed out and can't sign in, guests can't order, and its unpaid invoices are voided.

**Resume** undoes either one. Suspending is different: it pauses guest ordering but still lets staff sign in.

**Restaurant email (Brevo, SendGrid or any SMTP server).** In a restaurant's **Email** section, pick a provider and enter the sender address and the key or password:

| Provider | Free option | What you enter |
|---|---|---|
| **Brevo** | 300 emails/day free | API key (Brevo → SMTP & API → API keys) |
| **SendGrid** | Trial / paid | API key with "Mail Send" permission |
| **SMTP** | Gmail, Outlook, Zoho (with an *app password*), Mailtrap, your own server | Host, port (587, or 465 with SSL), username, password |

Click **Send test email** to check it. From then on, that restaurant's staff invitations go out from its own address. If the provider ever fails, DineCore sends the email through its own mail server instead, so nothing is lost. Keys are encrypted before they're stored and are never shown again. The screen only shows "key ending …abcd". Platform emails (login details, invoices, reminders) always come from DineCore.

---

## 8. Turn on the AI features (optional)

The AI menu concierge (for guests) and the AI description writer (for owners) use Claude.

1. Get an API key from https://console.anthropic.com. Alternatively, run `ant auth login` and set `AI_ENABLED=true` in `.env`.
2. Open `.env` and set `ANTHROPIC_API_KEY=your-key`.
3. Restart `npm run dev`. The API log should say **"AI on"**.

Without AI, guests still get suggestions from a simple built-in matcher, and the "Write with AI" button explains that AI isn't configured.

---

## 9. Run the tests (optional)

```bash
npx nx run-many -t lint test typecheck build    # code checks and unit tests
npm run db:test                                 # database security tests
npm run test:api                                # 50 end-to-end API checks (needs npm run dev running)
npx playwright install chromium                 # once, for browser tests
npx nx e2e customer-web-e2e -- --project=chromium
```

`npm run test:api` creates a few test restaurants named "E2E Bistro…". That's harmless; suspend them from the platform admin if they bother you.

---

## 10. Try it on your phone (optional)

Your phone and computer must be on the same Wi-Fi. Find your computer's local IP (on Windows, run `ipconfig` and look for something like `192.168.1.20`), then:

1. In `.env`, add `http://192.168.1.20:4200` and `http://192.168.1.20:4201` to `CORS_ORIGINS`, and set `PUBLIC_ORDER_URL=http://192.168.1.20:4200`.
2. In `apps/customer-web/src/index.html`, change `<meta name="dc-api" content="http://localhost:3000">` to `http://192.168.1.20:3000`.
3. Start the guest app so the phone can reach it: `npx nx serve customer-web --host 0.0.0.0`.
4. Restart the API. QR codes now point to your computer's IP; print one or open it on the phone.

Undo these changes when you're done. Note that "View on your table" (AR) needs HTTPS on most phones, so it may not appear over plain `http://`.

---

## 11. Troubleshooting

| Problem | Fix |
|---|---|
| `docker compose up` fails: "ports are not available" | Something else uses 5433, 1026 or 8026. Stop it, or change `DB_PORT` in `.env` (and the port in both database URLs). |
| `docker: error during connect` | Docker Desktop isn't running. Start it and wait until it says "running". |
| API stops with "Invalid configuration" | `.env` is missing a value. Run `npm run setup` (it won't overwrite an existing file), or compare yours with `.env.example`. |
| "password authentication failed" after re-running `npm run setup -- --force` | New passwords don't match the existing database. Reset it: `docker compose down -v`, `docker compose up -d --wait`, `npm run db:migrate` (this deletes local data). |
| Port 3000 / 4200 / 4201 / 4202 "already in use" | An old dev server is still running. Close its terminal, or restart your computer. |
| Staff app says "Your session has expired" | Normal after a long break or an API restart. Sign in again. |
| Guest page says "session has ended" | The table was closed by the cashier. Scan (open) the table's QR link again. |
| Kitchen makes no sound | Browsers block sound until you interact. Turn on the 🔔 switch on the kitchen screen. |
| Emails never arrive | They aren't really sent in development. Open http://localhost:8026. |
| Menu photos don't show | The demo photos come from the internet (Unsplash). Check your connection, or upload your own photos. |

**Start completely fresh** (deletes all local data):

```bash
docker compose down -v
docker compose up -d --wait
npm run db:migrate
npm run seed:demo        # with npm run dev running
```

---

## Where to read more

- [README.md](../README.md): project overview
- [db/README.md](../db/README.md): running the SQL scripts by hand
- [docs/DEPLOYMENT.md](DEPLOYMENT.md): putting DineCore on a real server
- [docs/SECURITY.md](SECURITY.md): how data and money are protected
