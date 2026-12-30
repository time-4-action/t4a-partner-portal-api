# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm run dev       # Start with NODE_ENV=development (loads .env then .env.development)
npm start         # Start with NODE_ENV=production
npm run docs      # Generate README.md from JSDoc comments
npm test          # Unit tests (node:test, test/**/*.test.js) — offline, no DB or env needed
node --test test/feedValidator.test.js   # one file
npm run test:db   # Behaviour tests on a real PostgreSQL 18; needs TEST_DATABASE_URL (a throwaway server)
```

Tests use Node's built-in `node:test` runner (no framework dependency) and cover the pure logic: MetaKocka stock math (`warehouse.service.js` → `accumulateStockRows`), the Shopify pricing utils, title patterns, SKU matching (GraphQL stubbed), the sync engine's pure helpers, the feed validator and the schema route. They must stay offline — never call MetaKocka, PNV, Shopify or Anthropic; stub the module instead (see `test/shopifyMatch.test.js`). A module that drags in the AI service needs a dummy `ANTHROPIC_API_KEY` set before it is required (see `test/shopifySync.test.js`). CI runs `npm test` and `npm run test:db` after the syntax check.

`test/db/` runs the app against a real PostgreSQL with fakes for every outside service and a network guard that refuses anything but loopback. The answers, outgoing calls and database changes are compared with `test/golden/*.json`, recorded from the service while it still ran on MongoDB; `UPDATE_GOLDEN=1` rewrites them after an intended change. `npm run test:db:mongo` runs the same tests on the old MongoDB code (`TEST_MONGO_URL`), and `parity.db.js` compares both databases with random data.

## Architecture

Node.js/Express API that syncs product data from **PNV** (Partner.net Vision) into **PostgreSQL**, enriches it with stock and pricing from **Metakocka**, and exposes configurable product exports. Recurring work is scheduled **in-app**: the PNV catalogue refresh runs on the `PRODUCTS_DOWNLOAD_SCHEDULE` cron (`pnvScheduler.service.js`: PNV sync → AI categorization → Shopify push), and Own Source feeds run on their per-feed schedules (`externalScheduler.service.js`). The `/webhooks/sync/*` endpoints remain as manual/back-fill triggers (n8n no longer required).

### Startup sequence (`index.js`)

1. Loads `.env` (and `.env.development` in dev mode) from `DATA_PATH` or `cwd()`
2. Applies pending database migrations (`src/db/migrations.js`) and gives legacy export configs an empty owner
3. Closes runs the previous process left running
4. Starts the Express server on `PORT` (default 3000)

### Route layout (`src/app.js`)

All routes are under `/api/export`:

| Prefix | File |
|---|---|
| `/api/export/healthz` | inline in `src/app.js` — bare liveness probe for the CI deploy (no auth, no logging, no DB) |
| `/api/export/health` | `src/routes/healthRoutes.js` — public, no auth |
| `/api/export/schemas/own-source.v1.json` | `src/routes/schemaRoutes.js` — public, no auth, no DB. Serves `src/services/external/schema/own-source.v1.json` verbatim (`application/schema+json`, cacheable, ETag). The single source of truth for the Own Source feed format; recharge-partners-integration-api vendors a copy and compares against it, so a schema change is a contract change. |
| `/api/export/product` | `src/routes/productRoutes.js` |
| `/api/export/exports` | `src/routes/exportsRoutes.js` |
| `/api/export/categories` | `src/routes/categoriesRoutes.js` |
| `/api/export/custom-export` | `src/routes/customExportRoutes.js` |
| `/api/export/recharge` | `src/routes/rechargeRoutes.js` |
| `/api/export/webhooks` | `src/routes/webhookRoutes.js` — n8n triggers |

Internal admin surface (bearer-gated by `internalAdminToken` / `PARTNER_ADMIN_TOKEN`, consumed by the t4a-admin Partners section — NOT under `/api/export`):

| Prefix | File |
|---|---|
| `/api/admin/partners` | `src/routes/adminPartnersRoutes.js` — per-partner insight |
| `/api/admin/system` | `src/routes/adminSystemRoutes.js` — scheduler status + manual triggers (`GET /sync`, `POST /sync/pnv/run` full pipeline, `POST /sync/own-sources/:feedId/run`). Backed by `pnvScheduler.getStatus()` / `runManualRefresh()`. |

The **Sources API** (`/api/v1`, `src/routes/sourcesApiRoutes.js`, design `docs/sources-api.md`) is a versioned machine contract for another product (Recharge Hub) to configure and run ONE connected store's Shopify sources. Bearer-gated by a per-connection API key (`sourcesApiAuth.js`) bound to the store's domain; not JWT. It is a translation over `shopify_connections.config.scopes[]` and `shopify_sync_jobs` (`sourcesApi.service.js`) — scopes carry a stable `id`/`name`/`enabled` for it, and a run can target specific scope ids. Smoke test: `scripts/sources-api-smoke.js` (`--record` writes the contract fixtures to `docs/fixtures/sources-api/`, see its README; the AI smoke adds the `/ai/*` and 502/503 ones).

### Authentication

Two middleware options are available:

- **`src/middleware/auth0.js`** — Auth0 JWT bearer (`express-oauth2-jwt-bearer`). Currently commented out in `src/routes/export/index.js`.
- **`src/middleware/dualAuth.js`** — Tries JWT first (`Authorization: Bearer`), falls back to API key (`X-Api-Key` header or `api_key` body field). Sets `req.authContext` on success.
- **`src/middleware/webhookApiKey.js`** — Simple static key check for webhook endpoints (`x-api-key` header vs `WEBHOOK_API_KEY` env var).
- **`src/middleware/sourcesApiAuth.js`** — Bearer key for `/api/v1` (`Authorization: Bearer sk_t4a_…` + `X-Shop-Domain`), resolved against `shopify_connections.apiKeys[]` by `connectionApiKey.service.js`. 401 unknown key, 403 wrong shop, 409 store not active.

### PNV sync pipeline

Triggered by `POST /api/export/webhooks/sync/pnv`. Responds `202` immediately and runs in the background:

1. `pnvProductsSync.service.js` — authenticates with PNV (SHA1-hashed password in cookie), triggers CSV export, downloads CSV to `DATA_PATH/pnv/products.csv`
2. `processPnvProductExport.service.js` — parses the CSV, maps fields via `src/config/pnv/products.js`
3. Enriches each product with warehouse stock and pricing from Metakocka (`src/services/metakocka/`). Stock stored as `stock_amount` is the **free** (available-to-sell) amount = `free_amount`, falling back to `amount - reserved_amount` when a company has no reservations. Rows are **summed per code** across a warehouse's microlocations (`warehouse.service.js`); never use raw `amount` (it includes reservations → overselling).
4. Upserts products into the `products` table; products absent from CSV are soft-deleted (`active: false`)
5. Optionally POSTs a callback to a `webhook` URL when done

### AI categorization

Triggered by `POST /api/export/webhooks/sync/ai-categorization`. Uses Anthropic Claude (`@anthropic-ai/sdk`, model `claude-haiku-4-5`, structured outputs) to assign categories to uncategorized products. Categories are stored as an `ai_categories` array on each product document, keyed by `exportId`.

It runs over **two catalogues**:

- **Patrik (`products`)** — `identifyProductCategories(exportId)`. Gated by the export's `aiCategorizationEnabled` flag; run by the PNV scheduler. Categorizes every product with no entry for the set.
- **Own Source feeds (`external_products`)** — `identifyFeedProductCategories(feedId, exportId)`. Configured **per feed**, on the feed itself: `own_sources.aiCategorization = { enabled, exportIds[] }`. A feed can maintain **several** category sets at once; `executeRun` categorizes every one of them right before reading the feed's products, so every trigger (manual sync, post-import push, PNV fan-out) gets fresh categories. **Incremental** — a row is re-sent only when it has no entry for that set or its `contentHash` changed since the entry was written, so re-importing an unchanged feed makes no AI call. An entry with `manual: true` (a partner's override from the Categories page) is never re-categorized. Feed rows are sent as a compact view (name, vendor, supplier type/tags, de-HTML'd description, variant codes/sizes) rather than the whole document.

A categorization failure (empty category set, bad API key, provider outage) **never aborts the sync** — stock and prices still go out and tags fall back to the feed's own — but `ensureFeedCategorized` returns an `error` that `executeRun` records on the run's `errors[]`. Don't make it silent again: a swallowed failure is indistinguishable from "the sync worked but my tags never updated".

**Who decides what:** the feed decides *which sets exist*; the Shopify scope's `aiExportId` decides *which one of them supplies that store's tags*. If the scope names a set the feed no longer maintains (or names none), the engine falls back to the feed's first set — a store can never tag from a set the feed isn't categorizing.

A feed appears on `/categories` under each set it maintains (`ownSource.listFeedIdsForAiExport`); switching the feed off, or dropping a set, removes its products from that list and stops categorization, but keeps the stored categories so re-enabling costs nothing.

Run progress lives in `ai_categorization_runs`, keyed by `exportId` for the catalogue and `<exportId>:<feedId>` for a feed. **The `exportId` field on that doc IS the key** — a progress patch must never set it (feed runs carry the plain set id as `setId`).

Tags: `resolveTagsArray` gives a categorized product its **AI categories alone** — they replace whatever taxonomy the source shipped (PNV's `categories` for Patrik, the supplier's `tags` + expanded `categoryPaths` for a feed), so a store carries one taxonomy rather than two merged. A product with no category for the selected set falls back to its source's own tags rather than being stripped bare.

**Whether tags reach products already in the store is decided by the ownership mode, not by categorization** (`shopifySync.service.js:456`): `portal_authoritative` maintains them every sync; `create_then_handoff` sets them only at creation (`pricesOnly` forces `wantTags = false`); `stock_only` never touches content at all. `syncTags: false` also stops maintenance. The Shopify source panel warns about all three next to the category picker — if "tags aren't updating", check the mode before suspecting the categorizer.

### Custom exports (`src/services/customExport.service.js`)

Export configurations are stored in the `export_configs` table. Each config defines field selection, filters, and pricelist priority. Supports presets: `shopify`, `simple`, `detailed`, `inventory`. Generates CSV/JSON/XML on demand.

The **inventory preset** uses a dedicated code path (`generateInventoryRows()`) that produces a fixed-column Shopify inventory import CSV: `Handle, Title, Option1 Name, Option1 Value, Option2 Name, Option2 Value, Option3 Name, Option3 Value, SKU, HS Code, COO, {locationName}`. The last column header is the `inventoryLocationName` stored on the config — it must be an exact case-sensitive match of the Shopify location name. Field selection is skipped for inventory; only CSV export is supported (no JSON/XML).

### Analytics

`src/services/analytics.service.js` provides `monitorFunction(fn, actionName)` — wraps any async function, and measures duration (the write to the database was removed). Also tracks API request logs via `src/middleware/analytics.js` using PostHog (`posthog-node`).

### Database

PostgreSQL through the `postgres` package, plain SQL, no ORM. **Every query lives in `src/repositories/`**; services never write SQL. `src/db/` holds the pool, the numbered migrations (append only), and `table.js` with the operations all tables share.

Every table is `id text`, `seq`, `doc jsonb` plus columns generated from `doc` for whatever is filtered, sorted or unique. `doc` is the whole document, because a missing field and null mean different things to filters and to API clients. To filter or sort on another field, add a generated column in a new migration. Dates in `doc` are ISO text and come back as `Date` only for the keys listed in `src/db/tables.js`: add a new date field there. Every call waits up to `DATABASE_WAIT_MS` (30 s) for a database that is away. Reads go through `retryRead`; every write goes through `sql.begin`, which asks the database whether a commit whose answer got lost was stored and so stores it exactly once: its callback can run more than once, so it must do nothing but SQL. Work whose result must not get lost (a renewed token, the end of a run) goes through `keepTrying`, which waits ten minutes. A database failure is never "non-fatal" in a sync: rethrow it (`isDatabaseFailure`), and keep Shopify calls and database calls in separate `try` blocks, because both fail with the same error codes. `test/db/interrupted.db.js` takes the database away at every step of a sync. `postgres` is pinned: before raising it, run `test/db/outage.db.js`, since version 3 ends the process when a connection is lost inside a transaction. Writers of many rows take an advisory lock (`lock`), so they never deadlock or create the same key twice.

The service only starts on a database with the table `copy_finished`, which `scripts/mongo-migration/copy.js` writes together with the data; `ALLOW_EMPTY_DATABASE=on` allows a new, empty one for local work. Keep that check when the folder goes.

Only one service works on a database (`src/db/instanceLock.js`): a second one waits, before it migrates or answers anything, until the first has ended, and 5 seconds more.

`scripts/mongo-migration/` is the one-time move from MongoDB; delete it, the `mongodb` package and `test:db:mongo` once the old database is gone.

| Table | Purpose |
|---|---|
| `products` | Synced PNV products with Metakocka enrichment and AI categories |
| `external_products` | Own Source feed catalogues (internal product shape); carries `ai_categories` when a Shopify source enables categorization |
| `ai_categorization_runs` | Latest AI run per key (`exportId`, or `<exportId>:<feedId>` for a feed) |
| `exports` | Export definitions (name, AI categorization enabled, roles/users) |
| `export_configs` | Custom export configurations (fields, filters, presets) |
| `scheduler_state` | Per-scheduler state (`pnv-products-sync` last-run + lock; `shopify-pending-cleanup` last-sweep) |
| `pnv_sync_runs` | PNV catalogue-refresh run history (one row per run; `trigger`, `result`, `stats`, durations) |

### `products` document shape

A product is a **parent** with an optional `child_products` array of **variants**. Variants are normally the sellable SKUs; the parent groups them.

- **Parent:** `code`, `token` (handle), `product_name`, `short_description`/`detailed_description` (HTML), `images[]`, `additional_content[]` (raw HTML blocks from PNV "Dodatna vsebina N" — spec tables, text, links; empty slots dropped), `categories[]` (PNV path), `ai_categories[]`, `published`, `active`, `archived`, `stock_amount` (often `0` — variants carry stock), `pricelist[]` (often empty — variants carry pricing), `ean_code`, `size`.
- **Variant (`child_products[]`):** `code` (**SKU**), `ean_code` (**barcode**), `token`, `product_name`, `size` (variant option, e.g. `"77"`), `stock_amount`, `images[]`, per-variant flags (`published`, `archived`, `cart`, `new`, `recomended`), and `pricelist[]`.
- **`pricelist[]`:** array of `{ name, valid_from, price, vat }` — e.g. `RRP 2025` (`vat: 22`) and a future-dated `RRP 2026` (`vat: 0`). No single price field; resolve via `getPriceFromPriority(variant, pricelistPriority)` in `customExport.service.js`. VAT and `valid_from` vary per list. The Shopify push resolves the sell price that way and, optionally, a compare-at ("was") price from ONE named list (`compareAtPricelist` → `resolvePushCompareAt` in `shopifySync.service.js`); see `shopify_integration_progress.md` §9 for the fields/sale-policy semantics.
- **`ai_categories[]`:** `{ exportId, categoryId, categoryName }` — categorization is per export, keyed by `exportId`.
- **Publishing:** parents and variants each have a `published` flag; a published parent may contain unpublished variants. Exports are **always published-only** — `applyFilters` drops unpublished parents and narrows `child_products` to published variants.
- **No-variant products:** if `child_products` is empty, the parent is the sellable item (use its own `code`/`pricelist`/`stock_amount`).

### Shopify integration (built — see `shopify_integration_progress.md`)

Partners connect their own Shopify store and receive an automated one-way product push. Everything under `src/services/shopify/` + `src/controllers/shopifyController.js` is live: OAuth connect/callback, per-connection config (per-source `scopes[]`), the rate-limited per-shop sync engine (`shopifySync.service.js` — match → create → stock → price/content → images/publish), and the `shopify_connections` / `shopify_product_map` / `shopify_sync_jobs` tables. The design is `shopify_integration.md` (repo root); **the accurate status doc is `shopify_integration_progress.md`** — its numbered sections (price factor §6, multi-location §7, rounding §8, compare-at + sale policy §9) record the decisions behind each pricing setting. Start there before touching pricing or ownership behaviour.

## Environment variables

See README.md for the full table. Key variables: `DATABASE_URL`, `PNV_BASE_URL`, `PNV_EXPORT_PRODUCTS_URL`, `PNV_USER`, `PNV_PASS`, `PNV_GROUP`, `PNV_USER_ID`, `METAKOCKA_ID`, `METAKOCKA_KEY`, `ANTHROPIC_API_KEY`, `WEBHOOK_API_KEY`, `PRODUCTS_DOWNLOAD_SCHEDULE`.

`.env` files are loaded from `DATA_PATH` if set (Docker mounts `/data`), otherwise from the project root.
