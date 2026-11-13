// @ts-nocheck
// Schema changes for the ServiceNow (Gate6 licensing) database, applied automatically.
//
// Each migration checks the current table first and only changes it when needed, so it is
// safe to run on every start: on a database that is already up to date it does nothing.
// They run once per process (server start / Lambda cold start) and again on demand if the
// first attempt failed (for example the database wasn't reachable yet).
const Sequelize = require('sequelize');

// companies.caseLinking: per-company switch for linking logged calls to CSM cases.
// Off by default; turned on only for companies that asked for it.
async function addCompaniesCaseLinkingColumn(sequelize) {
    const queryInterface = sequelize.getQueryInterface();
    const table = await queryInterface.describeTable('companies');
    if (table.caseLinking) return false;
    await queryInterface.addColumn('companies', 'caseLinking', {
        type: Sequelize.BOOLEAN,
        allowNull: false,
        defaultValue: false
    });
    console.log('[ServiceNow][migrations] Added caseLinking column to companies table');
    return true;
}

const MIGRATIONS = [
    { name: 'companies.caseLinking', run: addCompaniesCaseLinkingColumn }
];

let readyPromise = null;

// Runs all migrations once. Resolves true when the schema is up to date, false when there is no
// database or a migration failed (logged; retried on the next call). Never throws.
function runMigrations(sequelize) {
    if (!sequelize || typeof sequelize.getQueryInterface !== 'function') return Promise.resolve(false);
    if (!readyPromise) {
        readyPromise = (async () => {
            for (const migration of MIGRATIONS) {
                await migration.run(sequelize);
            }
            return true;
        })().catch((error) => {
            console.error('[ServiceNow][migrations] Migration failed; will retry on next use:', error?.message);
            readyPromise = null;
            return false;
        });
    }
    return readyPromise;
}

// For tests: forget that migrations already ran.
function resetMigrationsForTest() {
    readyPromise = null;
}

module.exports = {
    MIGRATIONS,
    runMigrations,
    addCompaniesCaseLinkingColumn,
    resetMigrationsForTest
};

export {};
