/**
 * The environment of every database test: dummy values only, never a developer's `.env`.
 * Schedulers are off, no real host is configured, and secrets are fixed test strings.
 */
Object.assign(process.env, {
    NODE_ENV: 'test',
    ANTHROPIC_API_KEY: 'test',
    SHOPIFY_TOKEN_ENC_KEY: 'a'.repeat(64),
    SHOPIFY_STATE_SECRET: 'state-secret',
    SHOPIFY_API_KEY: 'shared-client-id',
    SHOPIFY_API_SECRET: 'shared-client-secret',
    SHOPIFY_API_BASE_URL: 'https://api.example.test',
    SHOPIFY_PORTAL_RETURN_URL: 'https://portal.example.test/integrations/shopify',
    PARTNER_ADMIN_TOKEN: 'admin-token',
    WEBHOOK_API_KEY: 'webhook-key',
    AUTH0_ISSUER_BASE_URL: 'https://example.test/',
    AUTH0_AUDIENCE: 'https://example.test/api',
    PRODUCTS_DOWNLOAD_SCHEDULE: 'off',
    EXTERNAL_SCHEDULER: 'off',
    METAKOCKA_ID: 'mk-company',
    METAKOCKA_KEY: 'mk-key',
    PNV_BASE_URL: 'https://pnv.example.test',
    PNV_EXPORT_PRODUCTS_URL: 'https://pnv.example.test/export',
    PNV_USER: 'u',
    PNV_PASS: 'p',
    PNV_GROUP: 'g',
    PNV_USER_ID: '1'
});
process.env.DATA_PATH = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'export-api-test-'));
