const { categories } = require('../repositories');
const { isValidId } = require('../utils/ids');

const getAllCategories = async () => categories.list();

const getCategoriesByExportId = async (exportId) => categories.listBySetInLabelOrder(exportId);

const createCategory = async (exportId, label) => categories.insert({ exportId, label });

const createManyCategories = async (items) => (items.length ? categories.insertMany(items) : 0);

const updateCategory = async (id, label) => (isValidId(id) ? categories.updateLabel(id, label) : null);

const deleteCategory = async (id) => (isValidId(id) ? categories.remove(id) : 0);

const deleteCategoriesByExportId = async (exportId) => categories.removeBySet(exportId);

module.exports = {
    getAllCategories,
    getCategoriesByExportId,
    createCategory,
    createManyCategories,
    updateCategory,
    deleteCategory,
    deleteCategoriesByExportId,
};
