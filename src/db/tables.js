const { defineTable } = require('./table');

/**
 * Every table with the keys that hold dates. Under any other key a date would come back as text.
 */
const tables = [
    defineTable('products', ['createdAt', 'updatedAt', 'valid_from', 'at']),
    // `valid_from` stays text here: a feed's pricelists carry whatever the supplier wrote.
    defineTable('external_products', ['importedAt', 'createdAt', 'at']),
    defineTable('own_sources', ['createdAt', 'updatedAt', 'nextRunAt', 'lockedUntil', 'lastImportAt', 'lastFetchAt', 'lastValidatedAt']),
    defineTable('external_import_runs', ['startedAt', 'finishedAt', 'createdAt']),
    defineTable('export_configs', ['createdAt', 'updatedAt', 'grantedAt', 'lastUsedAt']),
    defineTable('exports', ['createdAt', 'updatedAt']),
    defineTable('categories', ['createdAt', 'updatedAt']),
    defineTable('ai_categorization_runs', ['startedAt', 'finishedAt', 'updatedAt']),
    defineTable('ai_analytics', ['ts']),
    defineTable('activity_log', ['timestamp']),
    defineTable('partner_activity', ['lastActiveAt']),
    defineTable('partner_notes', ['createdAt']),
    defineTable('pnv_sync_runs', ['startedAt', 'finishedAt', 'createdAt']),
    defineTable('scheduler_state', ['nextRunAt', 'lockedUntil', 'lastStartedAt', 'lastFinishedAt', 'updatedAt', 'lastSweepAt']),
    defineTable('shopify_app_registrations', ['createdAt']),
    defineTable('shopify_connections', ['tokenExpiresAt', 'refreshTokenExpiresAt', 'installedAt', 'lastSyncAt', 'createdAt', 'updatedAt', 'lastUsedAt', 'revokedAt']),
    defineTable('shopify_product_map', ['createdAt', 'updatedAt', 'matchedAt', 'lastPushedAt', 'deletedInStoreAt']),
    defineTable('shopify_unfinished_products'),
    defineTable('shopify_sync_jobs', ['startedAt', 'finishedAt', 'createdAt', 'updatedAt', 'nextAttemptAt'])
];

module.exports = Object.fromEntries(tables.map((table) => [table.name, table]));
