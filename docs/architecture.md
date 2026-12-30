# Architecture

This document describes the system design, data flow, and key components of the Export API.

---

## System Overview

The Export API is a Node.js/Express application that acts as a data hub between multiple external services:

```
┌──────────────────────────────────────────────────────────────────────┐
│                        External Services                             │
│                                                                      │
│   ┌─────────┐    ┌────────────┐    ┌──────────┐    ┌─────────────┐  │
│   │   PNV   │    │ Metakocka  │    │  Gemini  │    │    n8n      │  │
│   │ (source)│    │(enrich)    │    │  (AI)    │    │(scheduler)  │  │
│   └────┬────┘    └─────┬──────┘    └────┬─────┘    └──────┬──────┘  │
│        │               │               │                  │         │
└────────┼───────────────┼───────────────┼──────────────────┼─────────┘
         │               │               │                  │
         ▼               ▼               ▼                  ▼
┌──────────────────────────────────────────────────────────────────────┐
│                          Export API                                   │
│                                                                      │
│   ┌─────────────┐  ┌─────────────┐  ┌─────────────┐                │
│   │  Webhooks   │  │   Custom    │  │   Health    │                │
│   │  (sync,     │  │   Exports   │  │   Check     │                │
│   │   AI cat.)  │  │  (CRUD +    │  │             │                │
│   │             │  │   download) │  │             │                │
│   └──────┬──────┘  └──────┬──────┘  └─────────────┘                │
│          │                │                                          │
│          ▼                ▼                                          │
│   ┌──────────────────────────────────────┐                          │
│   │            PostgreSQL                 │                          │
│   │                                      │                          │
│   │  products   exports   export_configs │                          │
│   │  categories ...                      │                          │
│   └──────────────────────────────────────┘                          │
│                         │                                            │
└─────────────────────────┼────────────────────────────────────────────┘
                          │
                ┌─────────┼─────────┐
                ▼         ▼         ▼
              CSV       JSON       XML
           (Shopify)  (custom)  (Recharge)
```

---

## Key Design Decisions

### No Internal Scheduler

All recurring jobs are triggered externally by **n8n** via webhook endpoints. This keeps the API stateless and lets scheduling logic live in n8n's visual workflow editor where it can be modified without code changes.

### Background Processing with Callbacks

Webhook endpoints respond immediately with `202 Accepted` and process in the background. An optional `webhook` callback URL allows n8n to chain jobs into pipelines.

### Soft Deletes

Products and export configurations use soft deletes (`active: false` / `isActive: false`) instead of hard deletes. This preserves audit trails and allows recovery.

### Dual Authentication

The API supports two auth strategies simultaneously:
- **JWT Bearer** (Auth0) for frontend/dashboard access
- **API Key** for programmatic/webhook access

The `dualAuth` middleware tries JWT first, then falls back to API key.

---

## Startup Sequence

```
index.js
  │
  ├── 1. Load .env from DATA_PATH (or cwd)
  │      └── In dev: overlay .env.development (override: true)
  │
  ├── 2. Connect to PostgreSQL and run pending migrations
  │      └── migrate() in src/db/index.js (safe when two processes start at once)
  │
  ├── 3. Close runs the previous process left running
  │
  ├── 4. Start Express server on PORT (default: 3000)
  │
  └── 5. Register graceful shutdown handlers (SIGTERM, SIGINT)
```

---

## Route Layout

Most routes are mounted under `/api/export`. Two surfaces sit outside it: the
product router is *also* mounted directly at `/api/product`, and the internal
admin surface lives under `/api/admin`.

| Route prefix | File | Auth | Docs |
|--------------|------|------|------|
| `/api/export/health` | `src/routes/healthRoutes.js` | Public | [health](api/health.md) |
| `/api/export/schemas` | `src/routes/schemaRoutes.js` | Public | [own-sources](api/own-sources.md#the-feed-contract) |
| `/api/product`, `/api/export/product` | `src/routes/productRoutes.js` | Optional webhook key (full catalogue) | [products](api/products.md) |
| `/api/export/exports` | `src/routes/exportsRoutes.js` | — | [exports](api/exports.md) |
| `/api/export/categories` | `src/routes/categoriesRoutes.js` | — | [categories](api/categories.md) |
| `/api/export/custom-export` | `src/routes/customExportRoutes.js` | JWT+role / Dual Auth (downloads) | [custom-exports](api/custom-exports.md) |
| `/api/export/shopify` | `src/routes/shopifyRoutes.js` | JWT+role / OAuth HMAC | [shopify](api/shopify.md) |
| `/api/export/external` | `src/routes/externalRoutes.js` | JWT+role | [own-sources](api/own-sources.md) |
| `/api/export/recharge` | `src/routes/rechargeRoutes.js` | Public | [recharge](api/recharge.md) |
| `/api/export/webhooks` | `src/routes/webhookRoutes.js` | Webhook API Key | [webhooks](api/webhooks.md) |
| `/api/admin/partners` | `src/routes/adminPartnersRoutes.js` | Internal admin token | [admin](api/admin.md) |
| `/api/admin/system` | `src/routes/adminSystemRoutes.js` | Internal admin token | [admin](api/admin.md) |

---

## Data Flow

### Product Sync Pipeline

```
PNV Admin Panel
     │
     │  1. Authenticate (cookie-based, SHA1 password)
     │  2. Trigger CSV export
     │  3. Download CSV
     ▼
┌─────────────────────────┐
│  CSV Parsing & Mapping  │  src/services/pnv/processPnvProductExport.service.js
│                         │  src/config/pnv/products.js (field mappings)
└───────────┬─────────────┘
            │
            ▼
┌─────────────────────────┐
│  Metakocka Enrichment   │  src/services/metakocka/warehouse.service.js (stock)
│                         │  src/services/metakocka/price.service.js (pricing)
└───────────┬─────────────┘
            │
            ▼
┌─────────────────────────┐
│  Upsert by code         │  products table
│  + Soft-delete removed  │  active: false for missing products
└─────────────────────────┘
```

### AI Categorization

```
Uncategorized Products (from the database)
     │
     │  Batched in groups of 30
     ▼
┌─────────────────────────┐
│  Google Gemini 2.5 Flash│  src/services/ai/categoryIdentification.service.js
│                         │
│  Input: product + list  │
│  of available categories│
│                         │
│  Output: categoryId per │
│  product                │
└───────────┬─────────────┘
            │
            ▼
┌─────────────────────────┐
│  Database update        │  products.ai_categories[] array
│                         │  Keyed by exportId
└─────────────────────────┘
```

### Export Generation

```
Export Config (from export_configs collection)
     │
     ├── Preset (shopify / simple / detailed / inventory)
     ├── Selected fields
     ├── Filters
     └── Pricelist priority
            │
            ▼
┌─────────────────────────┐
│  Load & Filter Products │  Apply all filter conditions (AND logic)
└───────────┬─────────────┘
            │
            ▼
┌─────────────────────────┐
│  Resolve Prices         │  Walk pricelist priority, first match wins
└───────────┬─────────────┘
            │
            ▼
┌─────────────────────────┐
│  Generate Output        │  CSV (with BOM) / JSON / XML
│                         │  Shopify: product rows + variant rows + image rows
│                         │  Inventory: fixed columns for Shopify import
└─────────────────────────┘
```

---

## Database

Queries live in `src/repositories/`, one module per subject; the pool, migrations and shared table operations in
`src/db/`. Each table holds the whole document in `doc` (jsonb) plus columns generated from it for what is filtered,
sorted or unique (see `src/db/migrations.js` for all of them).

| Table | Purpose | Key fields |
|------------|---------|------------|
| `products` | Synced product data with enrichments | `code`, `active`, `child_products[]`, `ai_categories[]`, `stock_amount`, `pricelist[]` |
| `exports` | Export definitions (groups of categories) | `name`, `aiCategorizationEnabled`, `roles[]`, `users[]` |
| `export_configs` | Saved export configurations | `name`, `preset`, `selectedFields[]`, `filters`, `pricelistPriority[]`, `isActive` |
| `categories` | Product categories per export | `exportId`, `name` |
| `shopify_connections`, `shopify_product_map`, `shopify_sync_jobs` | Connected stores, what was pushed to them, and the runs | `ownerSub`, `shopDomain`, `connectionId`, `sku` |
| `own_sources`, `external_products`, `external_import_runs` | Partners' own feeds, their products and imports | `feedId`, `externalId` |
| `scheduler_state`, `pnv_sync_runs` | Job locks and the history of catalogue refreshes | `nextRunAt`, `lockedUntil` |

---

## Middleware Stack

| Middleware | File | Purpose |
|------------|------|---------|
| `dualAuth` | `src/middleware/dualAuth.js` | JWT bearer + API key fallback |
| `webhookApiKey` | `src/middleware/webhookApiKey.js` | Static key check for webhooks (hard gate) |
| `detectApiKey` | `src/middleware/detectApiKey.js` | Non-blocking webhook-key detection → `req.hasFullAccess` (full product catalogue) |
| `internalAdminToken` | `src/middleware/internalAdminToken.js` | Shared bearer gate for the `/api/admin` surface |
| `analytics` | `src/middleware/analytics.js` | PostHog request logging |
| `logger` | `src/middleware/logger.js` | Request logging |
| `requireExportAccess` | `src/middleware/requireExportAccess.js` | Per-export authorization (`requireExportAccess` + `requireOwner`) |
| `requireExportRole` | `src/middleware/requireExportRole.js` | Auth0 `export` role check |
| `requireTier` | `src/middleware/requireTier.js` | Early-access tier (`alpha`/`beta`) check |

---

## External Dependencies

| Service | Purpose | SDK/Client |
|---------|---------|------------|
| PNV (Partner.net Vision) | Product source data (CSV) | HTTP (axios) |
| Metakocka | Stock levels & pricelist pricing | HTTP (axios) |
| Google Gemini | AI product categorization | `@google/generative-ai` |
| PostgreSQL | Primary data store | `postgres` |
| PostHog | Analytics & request tracking | `posthog-node` |
| Auth0 | JWT authentication | `express-oauth2-jwt-bearer` |
