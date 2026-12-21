'use strict';
const { normEmail } = require('./util');

/** R1.2: the account for an address is the active row with the lowest id. */
async function accountForEmail(q, email) {
  const e = normEmail(email);
  if (!e) return null;
  const r = await q.query(
    `SELECT id, email, full_name, role, clinic_id, active FROM users
      WHERE lower(btrim(email)) = $1 AND active = true ORDER BY id LIMIT 1`, [e]);
  return r.rows[0] || null;
}

/** Any row at all with that address (active or not) — used when refusing new accounts. */
async function anyUserWithEmail(q, email) {
  const e = normEmail(email);
  if (!e) return null;
  const r = await q.query(
    'SELECT id, email, active FROM users WHERE lower(btrim(email)) = $1 ORDER BY id LIMIT 1', [e]);
  return r.rows[0] || null;
}

async function getUser(q, id) {
  if (!Number.isInteger(id)) return null;
  const r = await q.query('SELECT id, email, full_name, role, clinic_id, active FROM users WHERE id=$1::int', [id]);
  return r.rows[0] || null;
}

function isStaff(user) {
  return !!user && (user.role === 'front_desk' || user.role === 'manager' || user.role === 'admin');
}

function isAdmin(user) { return !!user && user.role === 'admin'; }

function isManagerOrAdmin(user) {
  return !!user && (user.role === 'manager' || user.role === 'admin');
}

/** Staff authority over a clinic: admins over both, others over their own. */
function staffCoversClinic(user, clinicId) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.role === 'front_desk' || user.role === 'manager') {
    return user.clinic_id !== null && Number(user.clinic_id) === Number(clinicId);
  }
  return false;
}

function managerCoversClinic(user, clinicId) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.role === 'manager') return user.clinic_id !== null && Number(user.clinic_id) === Number(clinicId);
  return false;
}

/** The recipient address for email: trimmed and lowercased (R1.2). */
function mailAddress(user) { return normEmail(user.email); }

module.exports = {
  accountForEmail, anyUserWithEmail, getUser, isStaff, isAdmin, isManagerOrAdmin,
  staffCoversClinic, managerCoversClinic, mailAddress,
};
