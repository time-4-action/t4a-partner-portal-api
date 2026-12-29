const { categorySets } = require('../repositories');
const { isValidId } = require('../utils/ids');

/**
 * Retrieves all documents from the 'exports' collection.
 * @returns {Promise<Array<Object>>} A promise that resolves to an array of export documents.
 */
const getAllExports = async () => categorySets.list();

/**
 * Retrieves all documents from the 'exports' collection where AI categorization is enabled.
 * @returns {Promise<Array<Object>>} A promise that resolves to an array of export documents.
 */
const getAiEnabledExports = async () => categorySets.listAiEnabled();

/**
 * Retrieves an export document by its ID.
 * @param {string} id - The ID of the export document to retrieve.
 * @returns {Promise<Object|null>} A promise that resolves to the export document, or null if not found.
 */
const getExportById = async (id) => {
    // Ensure the ID is well-formed before querying
    if (!isValidId(id)) {
        console.warn(`Invalid ID format for getExportById: ${id}`);
        return null;
    }
    return categorySets.findById(id);
};

const createExport = async (fields) => {
    const doc = {
        name: fields.name,
        description: fields.description ?? '',
        aiCategorizationEnabled: fields.aiCategorizationEnabled ?? false,
        roles: fields.roles ?? [],
        users: fields.users ?? [],
    };
    return categorySets.insert(doc);
};

const updateExport = async (id, fields) => {
    if (!isValidId(id)) return null;
    const fieldsToSet = {};
    if (fields.name !== undefined) fieldsToSet.name = fields.name;
    if (fields.description !== undefined) fieldsToSet.description = fields.description;
    if (fields.aiCategorizationEnabled !== undefined) fieldsToSet.aiCategorizationEnabled = fields.aiCategorizationEnabled;
    if (fields.roles !== undefined) fieldsToSet.roles = fields.roles;
    if (fields.users !== undefined) fieldsToSet.users = fields.users;
    return categorySets.update(id, fieldsToSet);
};

const deleteExport = async (id) => (isValidId(id) ? categorySets.remove(id) : 0);

module.exports = { getAllExports, getAiEnabledExports, getExportById, createExport, updateExport, deleteExport };
