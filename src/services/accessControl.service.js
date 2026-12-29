const { exportConfigs } = require('../repositories');
const { isValidId } = require('../utils/ids');

/**
 * Grants access to an export for a grantee email.
 * The grantee's Auth0 sub is filled lazily on first access.
 */
const grantAccess = async (exportId, granteeEmail, grantorSub) => {
    if (!isValidId(exportId)) {
        const error = new Error('Invalid ID format');
        error.code = 'INVALID_ID';
        throw error;
    }

    const entry = {
        email: granteeEmail,
        sub: null,
        grantedAt: new Date(),
        grantedBy: grantorSub
    };

    const outcome = await exportConfigs.addAccess(exportId, entry);

    if (outcome === 'duplicate') {
        const error = new Error('Access already granted to this user');
        error.code = 'DUPLICATE_ACCESS';
        throw error;
    }
    if (outcome === 'missing') {
        const error = new Error('Export configuration not found');
        error.code = 'NOT_FOUND';
        throw error;
    }

    return entry;
};

/**
 * Revokes access for a grantee email.
 */
const revokeAccess = async (exportId, granteeEmail) => {
    if (!isValidId(exportId)) {
        const error = new Error('Invalid ID format');
        error.code = 'INVALID_ID';
        throw error;
    }

    if (!await exportConfigs.removeAccess(exportId, granteeEmail)) {
        const error = new Error('Export configuration not found');
        error.code = 'NOT_FOUND';
        throw error;
    }

    return true;
};

/**
 * Lists all access entries for an export.
 */
const listAccess = async (exportId) => {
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

    return config.accessList || [];
};

module.exports = { grantAccess, revokeAccess, listAccess };
