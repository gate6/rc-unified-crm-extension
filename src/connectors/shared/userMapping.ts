// @ts-nocheck
// Admin "User mapping" helpers shared by the connectors.
//
// When a call or SMS is logged on behalf of an agent (server-side call logging, or an admin
// assigning the log), core passes additionalSubmission.isAssignedToUser together with the agent's
// RingCentral extension id (adminAssignedUserRcId). The admin's saved mapping in
// adminConfigs.userMappings ([{ crmUserId, rcExtensionId: [...] }]) tells us which CRM user that
// agent is, so the log can be attributed to them instead of the connected admin.
const { AdminConfigModel } = require('@app-connect/core/models/adminConfigModel');

// Returns the CRM user id mapped to the assigned agent, or null when the log isn't assigned, no
// mapping exists, or the lookup fails. Never throws: logging must continue with the default owner.
async function getAssignedCrmUserId({ additionalSubmission, hashedAccountId }) {
    if (!additionalSubmission?.isAssignedToUser) return null;
    const rcExtensionId = additionalSubmission.adminAssignedUserRcId;
    if (rcExtensionId === undefined || rcExtensionId === null || rcExtensionId === '' || !hashedAccountId) return null;
    try {
        const adminConfig = await AdminConfigModel.findByPk(hashedAccountId);
        const target = String(rcExtensionId);
        const mapping = (adminConfig?.userMappings || []).find(m => {
            // Older rows stored a single string; newer rows store an array of extension ids.
            const ids = Array.isArray(m.rcExtensionId) ? m.rcExtensionId : [m.rcExtensionId];
            return ids.some(id => id !== undefined && id !== null && String(id) === target);
        });
        return mapping?.crmUserId ?? null;
    } catch (error) {
        console.warn('[UserMapping] Could not read user mapping:', error.message);
        return null;
    }
}

// Error thrown when the CRM user list can't be loaded. Thrown instead of returning an empty list:
// the extension replaces all saved mappings with whatever list it gets, so an empty list after a
// temporary CRM failure would wipe every mapping. Core returns it as a 400 { error: message } and
// the extension keeps the saved mappings.
function userListError(crmName, error) {
    const reason = error?.response?.status ? `HTTP ${error.response.status}` : (error?.message || 'unknown error');
    const err = new Error(`Couldn't load ${crmName} users (${reason}). Please check the ${crmName} connection and try again.`);
    err.isUserListError = true;
    return err;
}

module.exports = {
    getAssignedCrmUserId,
    userListError
};

export {};
