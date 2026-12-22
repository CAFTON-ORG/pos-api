# Restful API Template

This is a Node.js TypeScript project that implements a RESTful API using Express.js, Prisma (PostgreSQL), and Redis, and follows a layered (routes → controllers → services → repositories) architecture. It also utilizes `express-rate-limit` and `helmet` for enhanced security, and Socket.IO for realtime events.

## Project Structure

The project is structured into several components that work together to handle HTTP requests and interact with the database:

### Prisma

- `prisma/schema.prisma` is the single source of truth for the data model (currently just `Todo`/`TodoStatus`, used to validate the setup end-to-end). Running `npx prisma generate` produces a typed client at `src/generated/prisma` (gitignored, regenerated on install).

### Utils

- `utils/prisma.ts` builds the shared `PrismaClient` instance, wired to Postgres via the `@prisma/adapter-pg` driver adapter.
- `utils/redis.util.ts` manages the Redis connection.
- `utils/logger.ts` configures Winston (console + file transports).

### Config

- `config.ts` loads environment variables via `dotenv` and exports them as typed constants (`DATABASE_URL`, `REDIS_HOST`/`REDIS_PORT`/`REDIS_PASSWORD`, JWT/mailer secrets, etc.).

### Repositories

- The `repositories` directory contains functions that talk to the database through the Prisma client. These handle operations such as creating, updating, and deleting records.

### Services

- The `services` directory contains modules that encapsulate business logic. They rely on the repositories to perform database operations.

### Controllers

- The `controllers` directory handles HTTP requests and responses. They validate input, call services, and shape the response back to the client.

### Routes

- The `routes` directory organizes route files per resource. `index.ts` is the main router that combines all resource-specific routes under `/api`.

## Local infrastructure (Postgres + Redis)

This project expects a local Postgres and Redis instance. A `docker-compose.yml` is provided for both — it only runs the infra, not the API itself:

```plaintext
docker compose up -d
```

This starts Postgres on `localhost:5432` (db `zoltalk`) and Redis on `localhost:6379` (no auth, local dev only), matching the defaults in `.env`.

## Configuration

The application's configuration values are managed using the `dotenv` package. Create a `.env` file (see `.env` for the current template) with at least:

```plaintext
PORT=3000
DATABASE_URL=
REDIS_HOST=localhost
REDIS_PORT=6379
REDIS_PASSWORD=
```

Other variables used by `config.ts` (mailer, JWT secrets, etc.) can be added as those features are wired up.

## Running the Project

1. Make sure you have Node.js, Yarn, and Docker installed.

2. Start the local infra:

```plaintext
docker compose up -d
```

3. Install project dependencies:

```plaintext
yarn install
```

4. Generate the Prisma client and apply migrations:

```plaintext
npx prisma generate
npx prisma migrate dev
```

5. Start the server in development:

```plaintext
yarn dev
```

6. Or build and start it:

```plaintext
yarn build
yarn start
```

## Docker image (production)

Production runs the `Dockerfile` (Render, Docker runtime). The image generates the Prisma client, compiles to `dist/` and keeps production dependencies only. That includes the Prisma CLI: the container runs `prisma migrate deploy` every time it starts, before the server (Render's free instances have no pre-deploy command). A failed migration stops the server from starting, so Render keeps the previous version. Set `MIGRATE_ON_START=false` once migrations run elsewhere, e.g. a pre-deploy command on a paid instance. Configuration comes from environment variables at runtime; nothing secret is baked in.

To run it on the Hostinger VPS instead, deployed by GitHub Actions on every push to `main`, see [docs/deploy-hostinger.md](docs/deploy-hostinger.md).

Build it and run it against the local `docker compose` services (from the container, the host is `host.docker.internal`):

```plaintext
docker build -t pos-api .
docker run --rm -p 10000:10000 -e DATABASE_URL=postgresql://postgres:password@host.docker.internal:5437/pos -e REDIS_HOST=host.docker.internal -e ACCESS_TOKEN_SECRET=dev -e REFRESH_TOKEN_SECRET=dev pos-api
docker run --rm -e DATABASE_URL=... pos-api npx prisma migrate status
```

- `GET /api/health` returns `200 {"status":"ok","db":"ok","redis":"ok"}`, or `503` naming the check that failed. It needs no sign-in and isn't rate-limited; the host's health check uses it.
- Startup fails fast: if Postgres or Redis can't be reached within 15 s, the process exits with code 1.
- On `SIGTERM` (every deploy) it stops taking connections, lets in-flight requests finish (up to 10 s), then closes Postgres and Redis.
- If Redis restarts, the API keeps running and reconnects on its own; `/api/health` reports `503` until it does.
- In production (`NODE_ENV=production`) logs go to stdout only; `error.log` and `combined.log` are written in development.
- Rate limits apply in production only (`src/middleware/rate-limit.middleware.ts`). The general limit (1000 requests / 15 min) is **per signed-in user**: keyed by the verified access token, or the refresh cookie on `/api/auth/*`, and by IP only before sign-in. It isn't per IP because every browser call arrives through pos-web's proxy, so `req.ip` can be pos-web's address for all stores. Sign-in and forgot-password also have a strict limit (10 / 15 min) keyed by IP + email.

## Authentication

JWT auth for two roles, `ADMIN` and `EMPLOYEE`. There is no sign-up: an admin adds each employee, who gets an emailed link to set a password (or signs in with Google using that email).

- **Access token**: 15-minute JWT, sent as `Authorization: Bearer <token>`. Keep it in memory on the client, not localStorage.
- **Refresh token**: 7-day JWT in an httpOnly cookie scoped to `/api/auth`. Only its SHA-256 hash is stored (`UserSession`). Rotated on every refresh.
- **Google**: the web app gets an ID token from Google Identity Services and posts it to `/api/auth/google`. It only signs in users an admin already added.

First admin: set `ADMIN_EMAIL` (and optionally `ADMIN_PASSWORD`) in `.env`, then:

```plaintext
yarn db:seed
```

The seed also creates the units of measure, the "Main store" stock location and a starter set of categories (Beverages, Bakery, Grocery, Snacks, Household, Apparel, Hardware). It's safe to re-run: anything that already exists is left alone, including categories an admin renamed or archived.

A ready-to-use web app account (verified, signs in with a password, no business yet): set `SEED_USER_EMAIL` and `SEED_USER_PASSWORD` in `.env`, then run `yarn db:seed:user`. Re-run it after changing the password to change it.

### Demo data

For development, QA, screenshots and showing the app, `yarn db:seed:demo` fills a database with a working café: **Kapé Kanto**, the landing page's example store, with the same menu, prices and supplier.

```plaintext
yarn db:seed:demo             # into an empty database
yarn db:seed:demo --reset     # wipe the database first, then seed
yarn db:seed:demo --days 30   # a shorter history (the default is 90 days, ending today)
```

It runs the base seed first (and creates the `ADMIN_EMAIL` admin when that's set), then adds:

- the store's details (VAT registered), Main store, a kiosk that opened halfway through, a commissary warehouse and an archived pop-up;
- the staff below, 28 customers (seniors and PWDs among them) and five suppliers;
- a café menu with sizes, the Milk / Extras / Sweetness modifiers, retail goods and supplies;
- the history: daily sales with discounts, voids and refunds; deliveries, purchase orders, invoices, payments and returns in every status; transfers, waste and weekly counts.

Everything is written through the services, with the clock set to when it happened, so stock, the moving-average cost, VAT and the reports come out exactly as they would from the app. The same command gives the same store every time (a fixed random seed), with dates counted back from today. Each sale is a real checkout, so 90 days take a few minutes.

It never runs with `NODE_ENV=production`. It also refuses a database that already has demo data (add `--reset`) or a store's own products, sales or purchase orders (add `--force`: with `--reset` that deletes them). `--reset` empties every table, so don't point it at a database you want to keep.

Every demo account's password is `DEMO_PASSWORD` (default `demo1234`):

| Email | Who |
| --- | --- |
| `demo.owner@example.com` | Owner (admin): everything |
| `demo.cashier@example.com` | Cashier at Main store: the Register and their own sales |
| `demo.lead@example.com` | Shift lead: stock (view, adjust, count) and reports |
| `demo.stock@example.com` | Inventory & purchasing: orders, deliveries, transfers, costs |
| `demo.books@example.com` | Bookkeeper: supplier invoices and payments, reports |
| `demo.kiosk@example.com` | Cashier at the Katipunan kiosk |
| `demo.former@example.com` | Former cashier: disabled, can't sign in |
| `demo.invited@example.com` | Invited, hasn't accepted yet |

| Method | Path | Who |
| --- | --- | --- |
| POST | `/api/auth/login` | public |
| POST | `/api/auth/google` | public |
| POST | `/api/auth/refresh` | refresh cookie |
| POST | `/api/auth/logout` | refresh cookie |
| POST | `/api/auth/invite/accept` | public (invite token) |
| POST | `/api/auth/forgot-password/send-otp` · `verify-otp` · `reset` | public |
| GET | `/api/auth/me` | signed in |
| PATCH | `/api/auth/me/password` | signed in |
| POST | `/api/auth/logout-all` | signed in |
| GET, POST | `/api/admin/employees` | admin |
| PATCH | `/api/admin/employees/:id` | admin |
| POST | `/api/admin/employees/:id/resend-invite` · `disable` · `enable` | admin |
| DELETE | `/api/admin/employees/:id/sessions` | admin |

Sign-in, refresh, invite and reset responses are `{ message: { accessToken, user } }` and set the refresh cookie. A refresh can answer `409` when two requests from the same browser race; retry once.

**Permissions**: on top of their role, an admin can grant an employee `INVENTORY_VIEW`, `INVENTORY_RESTOCK`, `INVENTORY_ADJUST` and `COST_VIEW` by sending the full set as `permissions` to `PATCH /api/admin/employees/:id`. Admins have all of them. They ride in the access token, so changing them signs the employee out everywhere. `user.permissions` in auth responses and `/api/auth/me` is the effective set.

## Pagination

Every list reads **one page** from the database, never every row. Lists take `page` (from 1) and `pageSize` (default 20, at most 100; anything larger is capped, anything invalid gets the default) and answer:

```json
{ "message": { "items": [], "total": 0, "page": 1, "pageSize": 20 } }
```

This covers products, categories, inventory, a variant's stock history, sales and employees. The one exception is `GET /api/units`: the units of measure are a small fixed set from the seed. Background jobs work in batches too (image cleanup takes 100 at a time).

## Catalog

Money is whole centavos (`14500` = ₱145.00). Quantities are strings at the unit's precision (`"1.500"` kg, `"12"` pc). Without `COST_VIEW`, `cost` is left out of responses entirely.

| Method | Path | Who |
| --- | --- | --- |
| GET | `/api/units` | signed in |
| GET | `/api/categories?status=ACTIVE\|ARCHIVED&search&page&pageSize` | signed in |
| POST | `/api/categories` | admin |
| PATCH | `/api/categories/:id` (`name`, `status`) | admin |
| GET | `/api/products?page&pageSize&search&categoryId&status&sort=name\|price\|updated&dir=asc\|desc` | signed in |
| GET | `/api/products/:id` | signed in |
| POST | `/api/products` | admin |
| PUT | `/api/products/:id` | admin |
| POST | `/api/products/:id/archive` · `restore` | admin |
| POST | `/api/uploads/product-image` | admin |

`PUT /api/products/:id` takes the full variant list: variants sent with their `id` are updated, ones without are added, and existing ones left out are archived (never deleted) and give up their SKU and barcode. `initialStock` only applies to new variants and is recorded as an `INITIAL` stock movement. SKUs are stored uppercase; SKU and barcode are unique across all items (`409`). A variant with stock history can't change its unit.

## Sales

| Method | Path | Who |
| --- | --- | --- |
| POST | `/api/sales` | signed in |
| GET | `/api/sales?page&status&cashierId&from&to` | signed in (employees: own sales only) |
| GET | `/api/sales/:id` | signed in (employees: own sales only) |
| POST | `/api/sales/:id/void` (`reason`) | admin |
| POST | `/api/sales/:id/refunds` (`items: [{ saleItemId, quantity }]`, `reason`, `method?`) | admin |

Checkout body: `{ clientRequestId?, items: [{ variantId, quantity, lineDiscount?, special? }], orderDiscount?: { type: AMOUNT|PERCENT, value, reason }, specialDiscount?: { type: SENIOR|PWD, idNumber, name }, payments: [{ method: CASH|GCASH|CARD|OTHER, amount, reference? }] }`.

- **Prices come from the catalog**; the register only sends items and quantities.
- Each tracked item is **locked** and taken out of stock with a `SALE` movement in the same transaction as the sale. Selling more than is on hand returns `409 "Only 2 pc of Bread left."`, unless the store allows stock below zero (Settings → Store setup).
- **`clientRequestId`** (a UUID per checkout) makes a retried or double-clicked checkout return the first sale instead of charging twice.
- Only cash may exceed the total; the difference is `change`. GCash, card and other payments are exact. A short payment returns `400 "₱100.00 is still owed."`.
- **Senior/PWD** items (`special: true`) need `specialDiscount`. When the store is VAT-registered (Settings → Store setup) the 12% VAT comes off first (`lessVat`), then 20%. They can't carry another discount, and a sale with one can't have an order discount.
- Totals always add up: `total = subtotal − lessVat − discountTotal`, and when VAT-registered, `total = vatableSales + vatAmount + vatExemptSales`.
- **Void** (no refunds yet) and **refund** (any quantity of any items, repeatedly) put stock back with `RETURN` movements. A refund pays back each item's share of what was actually paid; the last of an item gets whatever remains, so refunds always add up to the line exactly.

## Analytics

`GET /api/analytics/sales?range=7d|30d|90d&scope=store|mine` (signed in) is the dashboard's sales report: the period ending today next to the same-length period before it. Employees always get their own sales (`scope` is forced to `mine`); admins choose.

- **Counts**: voided sales are left out; refunds come off the sale they belong to, on that sale's day.
- **Days and hours** are the store's (`STORE_TIMEZONE`, default `Asia/Manila`). `daily` has every day of the range (zero-filled); `hourly` is the average per day for each hour that had sales.
- `summary`: revenue, transactions, average sale, items sold (pieces counted one by one, weighed items once per line), plus **gross profit** from the cost recorded on each item at the time of sale, for viewers with `COST_VIEW` only (`itemsWithoutCost` says how many items had no cost and were left out).
- `byCategory`, `topProducts` (top 5 by net sales) and `paymentMix` (what each method brought in; cash minus the change handed back).
- Money is centavos and everything is added up in SQL.

## Product images (Cloudflare R2)

Photos are stored in an R2 bucket. Every object there is a row in the `File` table, and a product links to its photo by `imageFileId`; it never stores the key. The browser uploads directly to R2, so image bytes never pass through this API:

1. `POST /api/uploads/product-image` with `{ contentType, size }` (admin). JPEG, PNG or WebP, at most 2 MB. Creates a `PENDING` File and returns `{ fileId, uploadUrl, publicUrl, expiresIn }`.
2. The browser `PUT`s the file to `uploadUrl` within 5 minutes, sending the same `Content-Type`. Type and size are part of the signature, so R2 rejects anything else.
3. Save the product with `imageFileId: fileId`. The API checks the File exists, that no other product uses it, and (the first time) that the object is really in R2, then marks it `UPLOADED`. Responses carry `imageFileId` and `imageUrl`. Replacing or removing a photo deletes the old object and its File.

A nightly job deletes Files nothing uses after 24 hours, object and row together: uploads that never finished or were never saved. Photos of archived products are kept.

**Bucket setup**: create the bucket. Under its settings, turn on **Public Development URL** (local) or connect a **Custom Domain** (production). Add a **CORS Policy** allowing `PUT` and `GET` with the `Content-Type` header from the web app's origin(s), e.g. `http://localhost:3001`. Then create an R2 API token with **Object Read & Write** on that bucket only, and fill in the `R2_*` values in `.env` (see `.env.example`). With any of them missing, uploads answer `503` and the rest of the catalog works without photos.

## Inventory

| Method | Path | Who |
| --- | --- | --- |
| GET | `/api/inventory/summary` | `INVENTORY_VIEW` |
| GET | `/api/inventory?page&pageSize&search&categoryId&filter=all\|low\|out&sort=urgency\|name\|quantity\|value&dir=asc\|desc` | `INVENTORY_VIEW` |
| GET | `/api/inventory/variants/:id/movements?page&pageSize` | `INVENTORY_VIEW` |
| POST | `/api/inventory/variants/:id/restock` (`quantity`, `unitCost?`, `reason?`) | `INVENTORY_RESTOCK` |
| POST | `/api/inventory/variants/:id/adjust` (`type: ADJUSTMENT\|WASTE`, `quantity` · or `type: COUNT`, `countedQty` · `reason`, `override?`) | `INVENTORY_ADJUST` |
| POST | `/api/inventory/receipts` (`reference?`, `note?`, `lines: [{ variantId, quantity, unitCost? }]`, max 200) | `INVENTORY_RESTOCK` |
| POST | `/api/inventory/counts` (`reason`, `lines: [{ variantId, countedQty }]`, max 500) | `INVENTORY_ADJUST` |
| GET | `/api/settings` (`allowNegativeStock`, `vatRegistered`, who last changed them, and the store's details) | signed in |
| PATCH | `/api/settings/store` (any of the details; `expectedUpdatedAt` refuses a save from an outdated copy with 409) | admin |
| PATCH | `/api/settings/setup` (`vatRegistered`, `allowNegativeStock`; from the next sale on, past sales unchanged) | admin |

Admins pass every permission. Each change locks the item's stock row and writes the movement and the new level in one transaction, so concurrent changes queue instead of overwriting each other. The list puts out-of-stock items first, then low ones, unless sorted otherwise (`value` needs `COST_VIEW`; without it the default order is used). Stock can't go below zero (`409 "Only 3 pc left."`) unless the store allows it (Settings → Store setup), or an admin sends `override: true`, which records them as approver. A restock's `unitCost` becomes the item's cost, if the caller can see costs. History is paged, newest first.

**Store setup** (VAT-registered, stock below zero) is kept in the database and changed by admins in Settings; both start off. It used to come from `VAT_REGISTERED` / `ALLOW_NEGATIVE_STOCK` in `.env`, which are no longer read: after upgrading, an install that had either on turns it on again in Settings → Store setup.

**Receiving a delivery** (`/receipts`) and **counting stock** (`/counts`) change many items in one transaction, locking rows in variant-id order (the same as checkout, so they can't deadlock with a sale). All or nothing: a bad line (missing, listed twice, untracked, archived, wrong precision) fails the whole request with a message naming it, e.g. `"Line 2 (Old): this item is archived."`. A receipt writes one RESTOCK per line with the reference as the reason. A count works out each difference against what's on hand **when saved**, so sales during the count aren't lost, and records a COUNT only where it differs. It returns `{ adjusted, lines: [{ variantId, before, counted, difference }] }`.

## Testing

We use Mocha, Chai, and Supertest for testing. Run the tests with:

```plaintext
yarn test
```

Most specs need no database. The ones that do (catalog) run only when `TEST_DATABASE_URL` is set, because they wipe the tables they use; without it they're skipped. Point it at a throwaway database, never the one in `DATABASE_URL`:

```plaintext
docker exec pos-api-postgres-1 psql -U postgres -c "CREATE DATABASE pos_test"
DATABASE_URL=postgresql://postgres:password@localhost:5437/pos_test npx prisma migrate deploy
# then in .env:
TEST_DATABASE_URL=postgresql://postgres:password@localhost:5437/pos_test
```
