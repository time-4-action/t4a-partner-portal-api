const repositories = require('../repositories');
const { isValidId } = require('../utils/ids');

/**
 * Read-only insight surface for the t4a-admin "Partners" section. Every endpoint
 * is gated by internalAdminToken (shared bearer) and aggregates the partner
 * portal's own collections, keyed by Auth0 `sub` (the partner identity). Secrets
 * (Shopify tokens, feed auth tokens) are never included in any response.
 */

const DOWNLOADS_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/** Drops encrypted tokens and secrets, and claim / key hashes, from a connection doc. */
function publicConnection(c) {
    if (!c) return c;
    const { accessTokenEnc, refreshTokenEnc, appClientSecretEnc, claimTokenHash, startedBy, apiKeys, ...rest } = c;
    return {
        ...rest,
        ...(apiKeys ? { apiKeys: apiKeys.map(({ keyHash, ...key }) => key) } : {}),
        _id: c._id?.toString?.() ?? c._id
    };
}

/** Drops the feed auth token from an own_source doc. */
function publicFeed(f) {
    if (!f) return f;
    const feed = f.feed ? { url: f.feed.url, authHeaderName: f.feed.authHeaderName || null } : null;
    return { ...f, _id: f._id?.toString?.() ?? f._id, feed };
}

/**
 * GET /api/admin/partners/overview[?subs=a,b,c]
 * Per-partner activity rollup. Returns an array keyed by ownerSub; the admin
 * app left-joins it onto the Auth0 export-role user list.
 */
exports.overview = async (req, res) => {
    try {
        const subsFilter = (req.query.subs || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
        const since = new Date(Date.now() - DOWNLOADS_WINDOW_MS);

        const { connections, ownSources, exportConfigs, activity } = repositories;
        const [connSummary, feedSummary, exportCounts, downloadCounts, rollups, topEvents] = await Promise.all([
            connections.summariseByOwner(subsFilter),
            ownSources.summariseByOwner(subsFilter),
            exportConfigs.countByOwner(subsFilter),
            activity.countEventsByPartner('export_download', since, subsFilter),
            activity.listPartners(subsFilter),
            activity.countEventsByPartnerAndType(subsFilter)
        ]);

        const map = new Map();
        const ensure = (sub, email) => {
            if (!sub) return null;
            if (!map.has(sub)) {
                map.set(sub, {
                    ownerSub: sub,
                    email: email || null,
                    shopifyConnections: { total: 0, active: 0, lastSyncAt: null, lastSyncStatus: null },
                    exports: { configs: 0, downloads30d: 0 },
                    feeds: { total: 0, active: 0, lastImportAt: null, lastResult: null },
                    lastActiveAt: null,
                    loginCount: 0,
                    topEvents: []
                });
            }
            const row = map.get(sub);
            if (email && !row.email) row.email = email;
            return row;
        };

        for (const c of connSummary) {
            const row = ensure(c.ownerSub, c.email);
            if (row) row.shopifyConnections = { total: c.total, active: c.active, lastSyncAt: c.lastSyncAt || null, lastSyncStatus: c.lastSyncStatus || null };
        }
        for (const f of feedSummary) {
            const row = ensure(f.ownerSub, f.email);
            if (row) row.feeds = { total: f.total, active: f.active, lastImportAt: f.lastImportAt || null, lastResult: f.lastResult || null };
        }
        for (const e of exportCounts) {
            const row = ensure(e.ownerSub, e.email);
            if (row) row.exports.configs = e.count;
        }
        for (const d of downloadCounts) {
            const row = ensure(d.ownerSub);
            if (row) row.exports.downloads30d = d.count;
        }
        for (const r of rollups) {
            const row = ensure(r.ownerSub, r.email);
            if (row) { row.lastActiveAt = r.lastActiveAt || null; row.loginCount = r.loginCount || 0; }
        }
        for (const t of topEvents) {
            const row = ensure(t.ownerSub);
            if (row && row.topEvents.length < 5) row.topEvents.push({ eventType: t.eventType, count: t.count });
        }

        res.json({ success: true, partners: Array.from(map.values()) });
    } catch (error) {
        console.error('[admin/partners] overview error:', error);
        res.status(500).json({ success: false, error: error.message });
    }
};

/**
 * GET /api/admin/partners/:sub
 * Full detail for one partner: connections, recent sync jobs, feeds, export
 * configs, recent downloads, and a "most interacted with" breakdown.
 */
exports.detail = async (req, res) => {
    try {
        const sub = req.params.sub;
        const since = new Date(Date.now() - DOWNLOADS_WINDOW_MS);

        const connections = (await repositories.connections.listByOwner(sub)).map(publicConnection);

        const syncJobs = connections.length
            ? await repositories.syncJobs.listByConnections(connections.map((c) => c._id), 20)
            : [];

        const feeds = (await repositories.ownSources.listByOwner(sub)).map(publicFeed);

        const exportConfigs = await repositories.exportConfigs.listForPartner(sub);

        const recentDownloads = await repositories.activity.listEvents(sub, 20, 'export_download');

        const [eventBreakdown, topExports, rollup] = await Promise.all([
            repositories.activity.countEventsByPartnerAndType([sub]),
            repositories.activity.topResources(sub, 'export_download', since, 5),
            repositories.activity.findPartner(sub)
        ]);

        // Resolve export-config names for the top-exports breakdown.
        const cfgById = new Map(exportConfigs.map((c) => [c._id.toString(), c.name]));

        res.json({
            success: true,
            partner: {
                ownerSub: sub,
                email: rollup?.email || connections[0]?.ownerEmail || null,
                lastActiveAt: rollup?.lastActiveAt || null,
                loginCount: rollup?.loginCount || 0,
                connections,
                syncJobs,
                feeds,
                exportConfigs,
                recentDownloads,
                mostInteractedWith: {
                    events: eventBreakdown.map((e) => ({ eventType: e.eventType, count: e.count })),
                    topExports: topExports.map((t) => ({
                        exportConfigId: t.resourceId,
                        name: cfgById.get(String(t.resourceId)) || null,
                        downloads: t.count
                    }))
                }
            }
        });
    } catch (error) {
        console.error('[admin/partners] detail error:', error);
        res.status(500).json({ success: false, error: error.message });
    }
};

/** GET /api/admin/partners/:sub/activity?limit=100 — reverse-chron event stream. */
exports.activity = async (req, res) => {
    try {
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);
        const events = await repositories.activity.listEvents(req.params.sub, limit);
        res.json({ success: true, events });
    } catch (error) {
        console.error('[admin/partners] activity error:', error);
        res.status(500).json({ success: false, error: error.message });
    }
};

/** GET /api/admin/partners/:sub/notes — newest first. */
exports.listNotes = async (req, res) => {
    try {
        const notes = await repositories.partnerNotes.list(req.params.sub);
        res.json({ success: true, notes });
    } catch (error) {
        console.error('[admin/partners] listNotes error:', error);
        res.status(500).json({ success: false, error: error.message });
    }
};

/**
 * POST /api/admin/partners/:sub/notes
 * Body: { text, authorName, authorEmail }. Author identity is stamped by the
 * admin app from its Auth0 session and trusted via the shared token.
 */
exports.addNote = async (req, res) => {
    try {
        const { text, authorName, authorEmail } = req.body || {};
        if (!text || !String(text).trim()) {
            return res.status(400).json({ success: false, error: 'text is required' });
        }
        const note = await repositories.partnerNotes.insert({
            ownerSub: req.params.sub,
            text: String(text).trim(),
            authorName: authorName || 'Admin',
            authorEmail: authorEmail || null,
            createdAt: new Date()
        });
        res.status(201).json({ success: true, note });
    } catch (error) {
        console.error('[admin/partners] addNote error:', error);
        res.status(500).json({ success: false, error: error.message });
    }
};

/** DELETE /api/admin/partners/:sub/notes/:noteId */
exports.deleteNote = async (req, res) => {
    try {
        if (!isValidId(req.params.noteId)) {
            return res.status(400).json({ success: false, error: 'invalid note id' });
        }
        if (!await repositories.partnerNotes.remove(req.params.sub, req.params.noteId)) {
            return res.status(404).json({ success: false, error: 'note not found' });
        }
        res.json({ success: true });
    } catch (error) {
        console.error('[admin/partners] deleteNote error:', error);
        res.status(500).json({ success: false, error: error.message });
    }
};
