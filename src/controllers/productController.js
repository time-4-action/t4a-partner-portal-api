const productService = require('../services/product.service');
const { share } = require('../utils/share');
const { isStaff } = require('../utils/staff');

const { SEARCH_MAX_LENGTH, SEARCH_MAX_WORDS } = productService;

/** Who is asking: decides which feed products they see on the Categories page. */
const viewerOf = (req) => ({ sub: req.auth?.payload?.sub, staff: isStaff(req) });

exports.getProductsWithAiCategories = async (req, res) => {
    try {
        const { exportId } = req.query;
        if (!exportId) {
            return res.status(400).json({ success: false, message: 'exportId query param is required.' });
        }
        const data = await productService.getProductsWithAiCategoriesForExport(exportId, viewerOf(req));
        res.json({ success: true, data });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

exports.setProductAiCategory = async (req, res) => {
    try {
        const { id } = req.params;
        const { exportId, categoryId, categoryName } = req.body;
        if (!exportId || !categoryId || !categoryName) {
            return res.status(400).json({ success: false, message: 'exportId, categoryId and categoryName are required.' });
        }
        const data = await productService.setProductAiCategory(id, exportId, categoryId, categoryName, viewerOf(req));
        if (!data) return res.status(404).json({ success: false, message: 'Product not found.' });
        res.json({ success: true, data });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

exports.removeProductAiCategory = async (req, res) => {
    try {
        const { id, exportId } = req.params;
        const data = await productService.removeProductAiCategory(id, exportId, viewerOf(req));
        if (!data) return res.status(404).json({ success: false, message: 'Product not found.' });
        res.json({ success: true, data });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

exports.clearAiCategoriesForExport = async (req, res) => {
    try {
        const { exportId } = req.params;
        const modified = await productService.clearAllAiCategoriesForExport(exportId, viewerOf(req));
        res.json({ success: true, modified });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

exports.getAllProducts = async (req, res) => {
    try {
        // A valid x-api-key unlocks the full catalogue (incl. unpublished/inactive).
        if (req.hasFullAccess) return res.json({ success: true, data: await productService.getAllProducts() });
        // Writing the catalogue as JSON takes longer than reading it, so the text is shared too.
        const body = await share('published products', async () => JSON.stringify({
            success: true, data: await productService.getAllProducts({ publishedOnly: true })
        }));
        res.type('json').send(body);
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

exports.getProductByIdentifier = async (req, res) => {
    try {
        const { code } = req.params;
        const product = await productService.getProductByIdentifier(code, { publishedOnly: !req.hasFullAccess });
        if (!product) {
            return res.status(404).json({ success: false, message: `Product with code ${code} not found.` });
        }
        res.json({ success: true, data: product });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

exports.searchProducts = async (req, res) => {
    try {
        const { q, cat } = req.query;
        if (!q || q.trim().length < 2) {
            return res.status(400).json({ success: false, message: 'Query param q must be at least 2 characters.' });
        }
        if (productService.isSearchTooLong(q.trim())) {
            return res.status(400).json({ success: false, message: `Query param q can have at most ${SEARCH_MAX_LENGTH} characters and ${SEARCH_MAX_WORDS} different words.` });
        }
        const data = await productService.searchProducts(q.trim(), cat || null, {
            includeUnpublished: Boolean(req.hasFullAccess),
        });
        res.json({ success: true, data });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

exports.getProductsAsTsv = async (req, res) => {
    try {
        const { exportId } = req.params;
        const tsv = await productService.generateProductsTsv(exportId);

        res.header('Content-Type', 'text/tab-separated-values');
        res.header('Content-Disposition', 'attachment; filename="products.tsv"');
        res.send(tsv);
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};