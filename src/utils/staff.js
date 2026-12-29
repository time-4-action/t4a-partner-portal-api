/** The Auth0 claim that carries a person's roles, in every access token. */
const ROLES_CLAIM = 'https://time-4-action.com/roles';

/** The roles that open the Partners section of t4a-admin: Time 4 Action staff who look after partners. */
const STAFF_ROLES = ['admin', 'partners-admin'];

/** True when the signed-in person is Time 4 Action staff. An API key never is. */
function isStaff(req) {
    const roles = req.auth?.payload?.[ROLES_CLAIM];
    return Array.isArray(roles) && roles.some((r) => STAFF_ROLES.includes(r));
}

module.exports = { STAFF_ROLES, isStaff };
