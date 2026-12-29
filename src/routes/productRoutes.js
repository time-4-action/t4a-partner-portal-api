const express = require('express');
const router = express.Router();
const productController = require('../controllers/productController');
const detectApiKey = require('../middleware/detectApiKey');
const jwtCheck = require('../middleware/auth0');
const requireExportRole = require('../middleware/requireExportRole');

// Flag requests that carry a valid x-api-key so read handlers can widen
// results to unpublished / inactive products (anonymous callers stay
// published-only). Non-blocking — never rejects.
router.use(detectApiKey);

router.get('/search', productController.searchProducts);
router.get('/', productController.getAllProducts);
router.get('/tsv/:exportId', jwtCheck, requireExportRole, productController.getProductsAsTsv);
router.get('/with-ai-categories', jwtCheck, requireExportRole, productController.getProductsWithAiCategories);
router.put('/:id/ai-category', jwtCheck, requireExportRole, productController.setProductAiCategory);
router.delete('/:id/ai-category/:exportId', jwtCheck, requireExportRole, productController.removeProductAiCategory);
router.delete('/ai-categories/export/:exportId', jwtCheck, requireExportRole, productController.clearAiCategoriesForExport);
router.get('/:code', productController.getProductByIdentifier);

module.exports = router;