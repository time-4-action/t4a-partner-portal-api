const crypto = require('crypto');
const { exportConfigs } = require('../repositories');
const { isValidId } = require('../utils/ids');

/**
 * Creates a new API key for an export configuration.
 * Returns the raw key once — it is not stored, only its SHA-256 hash is.
 */
const createApiKey = async (exportId, keyName, createdBySub) => {
    if (!isValidId(exportId)) {
        const error = new Error('Invalid ID format');
        error.code = 'INVALID_ID';
        throw error;
    }

    const exportShort = exportId.slice(0, 6);
    const randomHex = crypto.randomBytes(32).toString('hex');
    const rawKey = `pk_${exportShort}_${randomHex}`;
    const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');
    const keyPrefix = rawKey.slice(0, 16);
    const keyId = crypto.randomUUID();

    const now = new Date();
    const keyRecord = {
        keyId,
        name: keyName || 'API Key',
        keyHash,
        keyPrefix,
        createdAt: now,
        createdBy: createdBySub,
        lastUsedAt: null,
        isActive: true
    };

    if (!await exportConfigs.addApiKey(exportId, keyRecord)) {
        const error = new Error('Export configuration not found');
        error.code = 'NOT_FOUND';
        throw error;
    }

    // Return record without hash, plus the raw key (shown once only)
    const { keyHash: _omit, ...safeRecord } = keyRecord;
    return { rawKey, keyRecord: safeRecord };
};

/**
 * Revokes (soft-deletes) an API key by setting isActive to false.
 */
const revokeApiKey = async (exportId, keyId) => {
    if (!isValidId(exportId)) {
        const error = new Error('Invalid ID format');
        error.code = 'INVALID_ID';
        throw error;
    }

    if (!await exportConfigs.updateApiKey(exportId, keyId, { isActive: false })) {
        const error = new Error('API key not found');
        error.code = 'NOT_FOUND';
        throw error;
    }

    return true;
};

/**
 * Lists all API keys for an export, excluding keyHash.
 */
const listApiKeys = async (exportId) => {
    if (!isValidId(exportId)) {
        const error = new Error('Invalid ID format');
        error.code = 'INVALID_ID';
        throw error;
    }

    const config = await exportConfigs.findById(exportId);

    if (!config) {
        const error = new Error('Export configuration not found');
        error.code = 'NOT_FOUND';
        throw error;
    }

    return (config.apiKeys || []).map(({ keyHash: _omit, ...rest }) => rest);
};

/**
 * Verifies a raw API key.
 * Updates lastUsedAt as a fire-and-forget side effect.
 * Returns { exportConfig, keyId } or null if invalid.
 */
const verifyApiKey = async (rawKey) => {
    const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');

    const exportConfig = await exportConfigs.findByActiveKeyHash(keyHash);

    if (!exportConfig) return null;

    const keyRecord = exportConfig.apiKeys.find(k => k.keyHash === keyHash && k.isActive);
    if (!keyRecord) return null;

    // Fire-and-forget: update lastUsedAt
    exportConfigs.updateApiKey(exportConfig._id, keyRecord.keyId, { lastUsedAt: new Date() }).catch(() => {});

    return { exportConfig, keyId: keyRecord.keyId };
};

module.exports = { createApiKey, revokeApiKey, listApiKeys, verifyApiKey };
