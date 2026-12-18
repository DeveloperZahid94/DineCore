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

### Dishes that take different times

Every dish in an order is tracked separately.
- **By default, each dish goes out as soon as it's ready.** When the fries are done, the waiter's **Ready** tab shows "Table 5 · Ready: 1× Fries · Still cooking: Burger, Steak" with **Serve 1 ready dish**. The rest follow when they're done.
- **Kitchen:** tap a dish once to start it and again when it's ready. Each dish shows the time left, and turns red when late.
- **Guests:** **My orders** shows every dish, for example "Ready · on its way to you", "Cooking · about 6 min" or "In the queue · ready in about 12 min", plus when everything should be ready.
- **"Bring everything together"** is an optional checkbox in the guest's cart (and in the waiter's order screen), unticked by default. When ticked:
  - the longest dish starts first;
  - the others show **Start in m:ss** on the kitchen screen, so all the dishes finish at the same time;
  - the order reaches the waiter's **Ready** tab only when every dish is ready.

Times start from each dish's **prep time** in the menu. Once a branch has a few days of orders, DineCore uses how long each dish really takes there.

### Running the floor

**Draw your room once.** In **Tables & QR**, choose **Arrange floor**. Drag each table to where it stands, or select it and use the arrow keys (Shift moves it further). Pick its shape: **Square**, **Round** or **Long**. Then choose **Save floor plan**.

**Floor** then shows the room live, with each table coloured by state:
- **Free**, **Reserved** (a booking starts within the hour), **Seated**, **Confirm order**, **Food ready**, **Bill requested**, and **Merged** (joined to another table).
- Each seated table shows how long the guests have been there. Tables seated much longer than usual pulse and show **Long stay**.
- The header shows the **average stay** over the last 30 days and how many tables **turned today**.
- **Cards** switches back to the card view. Each device remembers your choice.

Tap a seated table for these actions. They need the **Transfer and merge tables** permission, which waiters and managers have.
- **Move guests:** the whole party moves to a free table. Their orders, requests and bill go with them.
- **Merge a table:** another table joins this one on one bill. If that table already had guests, their orders, phones and requests move to this bill. A guest who scans the merged table's QR code joins the main table. To split the tables again, tap the **×** next to the table's name, or open the merged table and choose **Separate**. Orders already placed stay on the main bill.
- **Move** (on an order): the order goes to another table. If that table is free, it is opened. Unpaid bills on both tables are recalculated. Once payment has started on a bill, its orders can't be moved.

Every move is recorded in the **Moves** tab with who made it, when, and the optional reason. Each order's own history also shows where it went. Moves can't be edited or deleted.

**Bookings** (waiters and managers):
- Choose **New booking** and enter the name, phone (optional), party size, time, length of stay and table (optional).
- A table can't be double-booked for overlapping times.
- An hour before the booking, the table shows as **Reserved** on the floor.
- When the guests arrive, tap **Seat**. If no table was booked, or the booked one is busy, pick a free table. You can also tap the reserved table on the floor and choose **Seat this booking**.
- Late bookings get a **No-show** button. You can **Restore** a cancelled booking or a no-show.
- Guest names and phone numbers are visible only to staff who handle bookings. They never appear in the audit log.

**Reports → Tables & turnover** shows, for any date range:
- tables turned;
- average and median dining time;
- turns per table per day;
- revenue per turn;
- the number of moves;
- when tables are seated (by hour);
- the busiest tables.

You can download the per-table figures as a CSV file.

### Reports for your accounts and tax returns

**Reports** has a menu of plain reports: tables of numbers, no charts. Pick a period once (this or last month, quarter, year, or **financial year**) and it stays while you move between reports. Every report has **CSV** (opens in Excel) and **Print / PDF** (choose "Save as PDF" in the print window). The printout shows your restaurant name, tax registration number, branches and period.

| Report | What it shows |
|---|---|
| **Profit & loss** | Income from paid bills without tax, expenses by category, net profit, and month by month. Tax collected is shown separately because it is owed to the tax office, not income. |
| **Sales** | Paid bills day by day: net sales, service charges, tax and total; payments received; voided bills. |
| **Item sales** | How many of each dish sold and for how much, by category. |
| **Tax** | Each tax and charge line, month by month, with your registration number: what you file for sales tax. |
| **Bill register** | Every bill number in the period, paid and voided, for audits. |
| **Cash book** | Money in from guests and out for expenses, per day and payment method. |
| **Expenses** | By category, supplier and month, and every expense. Filter by category or supplier, and include, leave out or show only salaries. |
| **Payroll** | Per employee over up to 12 months: days, hours, basic pay, extras, deductions, advances and net pay. |
| **Staff performance** | Hours, tables, guests, sales, guest calls and ratings per person. |

How the numbers are counted, the same in every report:
- A sale counts on the day its bill was **paid**. A reversed payment re-opens the bill, so it is not a sale. Voided bills are never sales.
- **Net sales** leave tax out, whether or not your menu prices include tax.
- An expense counts on its **expense date**. Salaries become an expense on the day a payroll is paid, and staff advances when they are given.
- **All branches** includes closed branches, so a year's totals stay complete.

The financial year starts in July for PKR and BDT, in April for INR and GBP, and in January otherwise. A long bill or expense list (more than 2,000 rows) is too long to print; use CSV for it.

## 6. Set up your own restaurant

1. Open http://localhost:4201 and choose **Create your restaurant**.
2. **Menu:** create categories, then dishes. Upload a photo (JPEG/PNG/WebP) and optionally a 3D model (`.glb`). Add sizes (variants) and extras (add-ons). **✦ Write with AI** drafts the description (needs AI, see section 8).
3. **Settings → Billing & service:** set your tax %, service charge %, and whether prices include tax.
   - Turn on **"Waiter confirms the first order"** if you're worried about people ordering from a photo of a QR code.
4. **Tables & QR:** add dining areas and tables, then **Print QR cards** and place one on each table.
5. **Staff:** invite your team by email. Invitation emails appear at http://localhost:8026; the link is also shown on screen in development.

Your new restaurant starts on a 30-day trial plan (1 branch, 15 tables, 10 staff). The platform admin can change plans.

**Set up taxes once.** Go to **Settings → Taxes & charges** and add your lines, for example **GST 16%** and **Service charge 5%**. The quick buttons fill in common ones; you can also add custom lines. You can choose:
- whether a tax also applies to the charges, such as GST on the service charge;
- whether your **menu prices already include tax**;
- your **tax number**, which is printed on every bill.

The example bill on the right shows the result as you type. These settings apply to every bill in every branch. Bills that were already issued keep the taxes they were issued with.

**Mark each dish's diet and allergens.** In **Menu**, open a dish and choose its **Diet** (Veg, Vegan, Egg or Non-veg), plus any of the 14 major **allergens** it contains. Guests then see the familiar veg / non-veg mark and an allergen box on each dish, and can filter the menu with **Veg**, **Non-veg** and **Allergies** (hide dishes that contain…). Unmarked dishes are hidden when a veg / non-veg filter is on, because they aren't confirmed.

**Popular dishes and smart suggestions work by themselves.** DineCore uses each branch's real orders:
- **Popular now** and **Best seller** badges show the branch's top sellers over the last 30 days.
- **Popular** labels in the dish sheet mark the extras guests choose most often.
- **Complete your meal** in the cart offers a popular extra for a dish already in the cart, dishes other tables ordered together with it, and a drink or dessert if the order has none.

With a brand-new menu there's no order history yet, so these appear after a few days of orders. **Chef's pick** (a tag you set) remains your own recommendation.

**WhatsApp notifications (optional).** In **Settings → WhatsApp**, choose how messages are sent:
- **Developer preview:** nothing leaves your computer. Messages appear in the **Message log** and the API console. Use it to try the flow. It isn't available on a production server.
- **Meta Cloud API:** enter your WhatsApp Business **phone number ID** and a permanent **access token**.
- **Twilio:** enter the **Account SID**, your WhatsApp **sender number** and the **auth token**.

Tokens are stored encrypted and never shown again. Next, set your **country code**, so local numbers like 0300… become +92 300…. Then pick which messages to send:
- order updates (received, ready and cancelled);
- receipts;
- booking confirmations and cancellations.

WhatsApp delivers messages a business starts only from **approved templates**. Create one template per message in Meta WhatsApp Manager or Twilio's Content Template Builder, using the variables listed on the settings screen ({{1}}, {{2}}, …). Then enter each template's name (Meta) or Content SID (Twilio). Use **Send test** to check the setup.

Nobody gets messages without saying yes:
- **Guests:** **My orders** offers **Get updates on WhatsApp**. The guest enters their number and ticks the box, which is never pre-ticked. The sentence they agreed to is kept as proof. They get order updates and the receipt for that visit, and can switch it off with **Stop**.
- **Bookings:** tick **Guest agreed to get the confirmation on WhatsApp** only after asking. The confirmation goes out straight away, and a cancellation is sent if the booking is cancelled.
- **Every message** ends with a **Stop these messages** link. After that, the number gets nothing more from your restaurant.

Phone numbers are cleared a day after the visit, and from the message log after 30 days.

**Guests see their bill on the phone.** In **My orders**, guests see an itemised bill with every tax and charge, marked **Preview**. Once the cashier generates the bill, it shows the bill number and becomes final.

---

## 7. Platform admin (you, as the DineCore operator)

For testing you can skip this and use the **Fill in demo admin** button on the login page (it signs in as `ops@dinecore.demo`; `npm run seed:demo` creates it).

To create your own admin account, run this once:

```bash
node tools/platform/create-admin.mjs --email you@example.com --name "Your Name"
```

It prints a **password** once only. Save it in a password manager, then sign in at http://localhost:4202 with your email and password.

To replace it with your own, use **Change password** at the top of the console. Forgot it? Run `node tools/platform/create-admin.mjs --reset --email you@example.com` to get a new one.

### What the platform admin can do

| Tab | What it's for |
|---|---|
| **Overview** | Money owed to you: outstanding, **overdue**, due in the next 7 days, collected in the last 30 days, and monthly recurring revenue. Plus restaurants by membership status. |
| **Restaurants** | Every restaurant, its membership status and unpaid balance. **New restaurant** onboards a client (see below). Open a row to manage it. |
| **Billing** | Every invoice, filterable by overdue, due soon, open, paid or void. **Remind**, **Record payment** or **Void** each invoice. **Generate due invoices** bills everyone whose paid period ends soon; **Remind all overdue** emails every late payer. |
| **Plans** | Four plans: Free Trial, Starter, Growth and Business. Change prices, limits, trial days and which modules each includes. Limits stop a restaurant from adding more branches, tables or staff; modules that are not included disappear from its menu. Turn a plan off to stop offering it (current members keep it). When the paid period is over a restaurant keeps working for 7 more days (the free trial: none), then new orders stop until you record a payment or change the *paid-through* date. |
| **Messages** | Show a banner to one restaurant or all of them, warn with a countdown and stop the service on that date, pause one restaurant at once (for example for an unpaid bill), or switch on maintenance mode for everyone. Stopping needs your password. Guests never see the text for staff. A pause can end by itself on a date or when the unpaid invoice is paid. This console keeps working during maintenance. |
| **Audit log** | Every platform action: who did it, when, from which IP, and why. |
| **SQL** | Read any table, for one restaurant or all. UPDATE, DELETE and TRUNCATE open a popup with the rows they would change and run only after you confirm with your password. TRUNCATE empties the table for the chosen restaurant only. DROP, CREATE and ALTER are impossible. Passwords and tokens are hidden, money records and history are read-only, and the old values are kept in the table `sql_changes`. At most 5,000 rows per change, and every statement is in the audit log. |
| **Backups** | One backup per restaurant: download it to your computer, store one in the database, or switch on automatic backups (how often, how many to keep). |
| **Migrations** | Which database changes are applied and which are waiting, with the SQL of each file. Waiting files are applied here after your password, with an optional backup of every restaurant first. Also: run history, and eight safety checks on the live database. On the live site it is view only, because GitHub applies migrations before each release. |

**Backups on your computer.**

```bash
node tools/platform/tenant-backup.mjs save                 # every restaurant, one file each, into var/backup
node tools/platform/tenant-backup.mjs restore <file>       # puts a restaurant back where it no longer exists
```

For the live database put `--env-file=var/deploy/production.env` right after `node`. Automatic backups stay in the same database, so they help against mistakes, not if the database itself is lost: save files on your computer too. Files contain personal data.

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

## 10. Test QR ordering on your phone

Your phone and computer must be on the **same Wi-Fi**. Stop `npm run dev` (Ctrl+C) and run this instead:

```bash
npm run dev:phone
```

It starts everything like `npm run dev`, finds your computer's Wi-Fi address (for example `192.168.1.14`), and prints it. While it runs:

- **QR codes point to your computer.** On the computer, open the staff app at http://localhost:4201, sign in, go to **Tables & QR** and open a table's QR code. Scan it with the phone's camera: the guest menu opens on the phone, and orders appear live in the kitchen and waiter screens on the computer.
- **No camera handy?** Open `http://<your-address>:4200/demo` on the phone.
- **Nothing to undo.** `.env` isn't changed; the settings exist only while `npm run dev:phone` runs.

If the phone can't load the page:
1. The first time, Windows asks whether Node.js may use the network. Allow it on **Private networks**.
2. In Windows Wi-Fi settings, your network must be set to **Private**, not Public.
3. If the address it found is wrong (for example a VPN address), pass yours: `npm run dev:phone -- --ip 192.168.1.14`.

QR codes you printed or downloaded while `npm run dev:phone` was running contain your computer's address and stop working when the address changes. "View on your table" (AR) needs HTTPS on most phones, so it may not appear over plain `http://`.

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
