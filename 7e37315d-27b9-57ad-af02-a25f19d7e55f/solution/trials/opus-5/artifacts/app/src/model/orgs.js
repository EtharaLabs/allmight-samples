'use strict';
const db = require('../db');
const { emailNormSql } = require('../util');

const ROLES = ['owner', 'manager', 'box_office', 'scanner'];
const INVITABLE_ROLES = ['manager', 'box_office', 'scanner'];

// R1.3 — what each role may do inside its own organization.
const CAPABILITIES = {
  members: ['owner'],
  manage: ['owner', 'manager'],            // venues, seat maps, events, promo codes
  cancel: ['owner'],
  devices: ['owner', 'manager'],
  dashboard: ['owner', 'manager', 'box_office'],
  orders: ['owner', 'manager', 'box_office'],
  export: ['owner', 'manager'],
  reminders: ['owner', 'manager'],
  door: ['owner', 'manager', 'box_office', 'scanner'],
};

function can(role, capability) {
  const allowed = CAPABILITIES[capability];
  return !!role && !!allowed && allowed.includes(role);
}

async function getOrg(orgId, conn) {
  if (!Number.isInteger(orgId)) return null;
  return (conn || db).one('select id, name from organizations where id = $1', [orgId]);
}

async function roleOf(orgId, userId, conn) {
  if (!Number.isInteger(orgId) || !userId) return null;
  const row = await (conn || db).one(
    'select role from memberships where organization_id = $1 and user_id = $2',
    [orgId, userId],
  );
  return row ? row.role : null;
}

async function membershipsOf(userId, conn) {
  if (!userId) return [];
  return (conn || db).rows(
    `select m.organization_id, m.role, o.name
       from memberships m join organizations o on o.id = m.organization_id
      where m.user_id = $1
      order by o.name, o.id`,
    [userId],
  );
}

async function members(orgId, conn) {
  return (conn || db).rows(
    `select m.user_id, m.role, u.full_name, u.email, ${emailNormSql('u.email')} as email_norm
       from memberships m join users u on u.id = m.user_id
      where m.organization_id = $1
      order by case m.role when 'owner' then 0 when 'manager' then 1
                           when 'box_office' then 2 else 3 end, u.full_name, u.id`,
    [orgId],
  );
}

async function createOrg(tx, name, ownerUserId) {
  const org = await tx.one(
    'insert into organizations (name, created_at) values ($1, now()) returning id',
    [name],
  );
  await tx.query(
    `insert into memberships (organization_id, user_id, role) values ($1, $2, 'owner')
     on conflict (organization_id, user_id) do update set role = 'owner'`,
    [org.id, ownerUserId],
  );
  return org.id;
}

async function venues(orgId, conn) {
  return (conn || db).rows(
    'select id, name, address, timezone from venues where organization_id = $1 order by name, id',
    [orgId],
  );
}

async function getVenue(orgId, venueId, conn) {
  if (!Number.isInteger(venueId)) return null;
  return (conn || db).one(
    'select id, organization_id, name, address, timezone from venues where id = $1 and organization_id = $2',
    [venueId, orgId],
  );
}

async function venueSections(venueId, conn) {
  return (conn || db).rows(
    `select sec.id, sec.code, sec.name,
            count(s.id)::int as seat_count,
            count(s.id) filter (where s.accessible)::int as accessible_count,
            min(s.row_label) as first_row, max(s.row_label) as last_row,
            max(s.seat_number)::int as seats_per_row
       from sections sec left join seats s on s.section_id = sec.id
      where sec.venue_id = $1
      group by sec.id, sec.code, sec.name
      order by sec.code`,
    [venueId],
  );
}

/** R4.4: a seat map is fixed once any event exists at the venue. */
async function venueSeatMapLocked(venueId, conn) {
  const row = await (conn || db).one('select 1 as x from events where venue_id = $1 limit 1', [venueId]);
  return !!row;
}

module.exports = {
  ROLES,
  INVITABLE_ROLES,
  CAPABILITIES,
  can,
  getOrg,
  roleOf,
  membershipsOf,
  members,
  createOrg,
  venues,
  getVenue,
  venueSections,
  venueSeatMapLocked,
};
