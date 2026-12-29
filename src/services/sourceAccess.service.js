const { getExportConfigById } = require('./customExport.service');
const { getPartnerEmail } = require('./activity.service');
const externalProducts = require('./external/externalProducts.service');
const ownSource = require('./external/ownSource.service');

/**
 * Which sources a store may push: its owner's own feeds, and the exports its owner may use. Checked
 * when a source is added to a store and again at the start of every run, before anything is read
 * from the source or sent to the store.
 */

/**
 * The exports a person may use, by the same rule as the list in the portal
 * (`getAllExportConfigs`): their own, the ones shared with them, and the ones without an owner.
 */
function mayUseExport(config, { sub, emails }) {
    const owner = config.owner?.sub ?? null;
    if (owner === null || owner === sub) return true;
    return (config.accessList || []).some((a) => (a.sub && a.sub === sub) || (a.email && emails.includes(a.email)));
}

async function mayUseFeed(feedId, sub) {
    // The id also goes into database queries, so anything but a plain string is refused.
    if (typeof feedId !== 'string' || !sub) return false;
    const feed = await ownSource.getRawByFeedId(feedId);
    if (feed) return feed.ownerSub === sub;
    // A deleted feed has nothing to push. If products of it were left behind they still have an owner.
    return (await externalProducts.readPublished(feedId)).every((p) => p.ownerSub === sub);
}

/** The export, or null when it does not exist (any more) or the id is not one. */
async function findExport(id) {
    try {
        return await getExportConfigById(id);
    } catch (error) {
        if (error.code === 'INVALID_ID') return null;
        throw error;
    }
}

/**
 * Throws FORBIDDEN when the store's owner may not use one of the sources. A source that no longer
 * exists passes: a run reports it by itself and has nothing to push for it.
 *
 * @param {Object} connection - raw or public connection; its owner is who the check is about
 * @param {Array<{ type?:string, feedId?:string, exportConfigId?:string }>} scopes
 * @param {{ email?: string }} [opts] - the owner's email from the current login, when there is one
 */
async function assertSourcesAllowed(connection, scopes, { email } = {}) {
    const sub = connection.ownerSub || null;
    let emails = null;
    const refused = [];
    for (const scope of scopes) {
        if (scope.type === 'own_source') {
            if (!(await mayUseFeed(scope.feedId, sub))) refused.push(scope.name || `feed ${scope.feedId}`);
            continue;
        }
        const config = await findExport(scope.exportConfigId);
        if (!config) continue;
        emails ??= [email, connection.ownerEmail, sub && await getPartnerEmail(sub)].filter(Boolean);
        if (!mayUseExport(config, { sub, emails })) refused.push(scope.name || `export ${scope.exportConfigId}`);
    }
    if (refused.length) {
        throw Object.assign(
            new Error(`This store's account has no access to: ${refused.join(', ')}. Remove the source from the store, or ask the owner of the source to share it.`),
            { code: 'FORBIDDEN' }
        );
    }
}

module.exports = { assertSourcesAllowed };
