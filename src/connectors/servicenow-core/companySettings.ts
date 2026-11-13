// @ts-nocheck
// Per-company feature switches stored on the companies table.
//
// Read with their own query instead of through the shared companies model, so the regular
// company lookups (login, licence, logging) never depend on a column that a migration adds.
const { QueryTypes } = require('sequelize');
const { runMigrations } = require('../servicenow-models/migrations');

// True only when the company's caseLinking column is true. False when there is no database,
// no company, the column can't be added/read, or any other error. Never throws.
async function isCaseLinkingEnabledForCompany({ sequelize, companyId }) {
    if (!sequelize || typeof sequelize.query !== 'function' || companyId === undefined || companyId === null) return false;
    try {
        const ready = await runMigrations(sequelize);
        if (!ready) return false;
        const rows = await sequelize.query(
            'SELECT "caseLinking" FROM companies WHERE id = :companyId LIMIT 1',
            { replacements: { companyId }, type: QueryTypes.SELECT }
        );
        const row = Array.isArray(rows) ? rows[0] : null;
        return row?.caseLinking === true || row?.caseLinking === 1 || String(row?.caseLinking).toLowerCase() === 'true';
    }
    catch (error) {
        console.warn('[ServiceNow][companySettings] could not read caseLinking; case linking off:', error?.message);
        return false;
    }
}

module.exports = {
    isCaseLinkingEnabledForCompany
};

export {};
