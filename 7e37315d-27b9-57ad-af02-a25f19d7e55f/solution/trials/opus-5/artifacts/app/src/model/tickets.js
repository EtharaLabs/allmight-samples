'use strict';
const db = require('../db');
const tz = require('../tz');
const secrets = require('../secrets');
const { emailNormSql, normEmail } = require('../util');

const TICKET_SELECT = `
  select tk.*,
         s.row_label, s.seat_number, s.accessible,
         sec.id as section_id, sec.code as section_code, sec.name as section_name,
         adm.scanned_at as app_admitted_at, adm.gate as app_admitted_gate,
         ref.completed_cents, ref.pending_cents
    from app_all_tickets tk
    join seats s on s.id = tk.seat_id
    join sections sec on sec.id = s.section_id
    left join app_admissions adm on adm.ticket_id = tk.ticket_id
    left join lateral (
      select coalesce(sum(amount_cents) filter (where status = 'completed'), 0)::int as completed_cents,
             coalesce(sum(amount_cents) filter (where status <> 'completed'), 0)::int as pending_cents
        from app_refunds r where r.ticket_id = tk.ticket_id
    ) ref on true
`;

const SEAT_ORDER = 'order by sec.code, s.row_label, s.seat_number, tk.ticket_id';

/** Shape a raw row into the ticket object the rest of the app uses. */
function decorate(row, venueTimezone) {
  if (!row) return null;
  const label = `${row.section_code}-${row.row_label}-${row.seat_number}`;
  const legacyAdmittedAt = row.legacy_checked_in_local
    ? tz.legacyToInstant(venueTimezone, row.legacy_checked_in_local, row.legacy_checked_in_fold)
    : null;
  const appAdmittedAt = row.app_admitted_at || null;
  let admission = null;
  if (legacyAdmittedAt && appAdmittedAt) {
    admission = appAdmittedAt.getTime() < legacyAdmittedAt.getTime()
      ? { at: appAdmittedAt, gate: row.app_admitted_gate }
      : { at: legacyAdmittedAt, gate: row.legacy_checked_in_gate };
  } else if (legacyAdmittedAt) {
    admission = { at: legacyAdmittedAt, gate: row.legacy_checked_in_gate };
  } else if (appAdmittedAt) {
    admission = { at: appAdmittedAt, gate: row.app_admitted_gate };
  }
  const purchasedAt = row.legacy
    ? tz.legacyToInstant(venueTimezone, row.purchased_local, row.purchased_fold)
    : row.purchased_at;
  const refundedCents = row.legacy
    ? row.legacy_refunded_cents
    : (row.completed_cents || 0);
  return {
    id: Number(row.ticket_id),
    orderId: Number(row.order_id),
    eventId: row.event_id,
    seatId: row.seat_id,
    legacy: row.legacy,
    status: row.status,
    rawStatus: row.raw_status,
    holderEmail: String(row.holder_email || '').trim(),
    holderEmailNorm: normEmail(row.holder_email),
    holderName: row.holder_name,
    buyerUserId: row.buyer_user_id,
    buyerEmail: String(row.buyer_email || '').trim(),
    buyerEmailNorm: normEmail(row.buyer_email),
    buyerName: row.buyer_name,
    faceCents: row.face_cents,
    discountCents: row.discount_cents,
    serviceFeeCents: row.service_fee_cents,
    facilityFeeCents: row.facility_fee_cents,
    taxCents: row.tax_cents,
    totalCents: row.total_cents,
    tokenVersion: row.token_version,
    barcode: row.barcode,
    paymentIntentId: row.payment_intent_id,
    sectionId: row.section_id,
    sectionCode: row.section_code,
    sectionName: row.section_name,
    rowLabel: row.row_label,
    seatNumber: row.seat_number,
    accessible: row.accessible,
    label,
    admission,
    purchasedAt,
    refundedCents,
    refundPendingCents: row.legacy ? 0 : (row.pending_cents || 0),
  };
}

/** R12.1: the ticket's current QR token. */
function tokenFor(ticket) {
  if (ticket.legacy && ticket.tokenVersion === 0) return ticket.barcode;
  return secrets.makeTicketToken(ticket.id, ticket.tokenVersion);
}

async function loadRaw(ticketId, conn) {
  if (!Number.isSafeInteger(ticketId)) return null;
  return (conn || db).one(`${TICKET_SELECT} where tk.ticket_id = $1`, [ticketId]);
}

async function load(ticketId, conn) {
  const row = await loadRaw(ticketId, conn);
  if (!row) return null;
  const venue = await (conn || db).one(
    `select v.timezone from events e join venues v on v.id = e.venue_id where e.id = $1`,
    [row.event_id],
  );
  return decorate(row, venue ? venue.timezone : 'UTC');
}

async function listForEvent(eventId, venueTimezone, conn) {
  const rows = await (conn || db).rows(
    `${TICKET_SELECT} where tk.event_id = $1 ${SEAT_ORDER}`, [eventId]);
  return rows.map((r) => decorate(r, venueTimezone));
}

async function listForHolder(emailNorm, conn) {
  const rows = await (conn || db).rows(
    `${TICKET_SELECT} where ${emailNormSql('tk.holder_email')} = $1 ${SEAT_ORDER}`,
    [emailNorm],
  );
  return attachTimezones(rows, conn);
}

async function listBoughtBy(userId, emailNorm, conn) {
  const rows = await (conn || db).rows(
    `${TICKET_SELECT} where (tk.buyer_user_id = $1 or ${emailNormSql('tk.buyer_email')} = $2) ${SEAT_ORDER}`,
    [userId, emailNorm],
  );
  return attachTimezones(rows, conn);
}

async function attachTimezones(rows, conn) {
  if (!rows.length) return [];
  const eventIds = Array.from(new Set(rows.map((r) => r.event_id)));
  const zones = await (conn || db).rows(
    `select e.id, v.timezone from events e join venues v on v.id = e.venue_id
      where e.id = any($1::int[])`,
    [eventIds],
  );
  const map = new Map(zones.map((z) => [z.id, z.timezone]));
  return rows.map((r) => decorate(r, map.get(r.event_id) || 'UTC'));
}

/**
 * Find the ticket a scanned token refers to.
 * @returns {{ticketId:number, version:number, kind:'barcode'|'signed'}|null}
 */
async function resolveToken(token, conn) {
  if (typeof token !== 'string' || !token) return null;
  const parsed = secrets.parseTicketToken(token);
  if (parsed) return { ticketId: parsed.ticketId, version: parsed.version, kind: 'signed' };
  if (token.length > 200) return null;
  const row = await (conn || db).one('select id from legacy_tickets where barcode = $1', [token]);
  if (row) return { ticketId: row.id, version: 0, kind: 'barcode' };
  return null;
}

/** Change a ticket's holder and rotate its QR token (R11.1). */
async function setHolder(tx, ticket, { email, name }) {
  if (ticket.legacy) {
    await tx.query(
      `insert into app_legacy_ticket_state (ticket_id, holder_email, holder_name, token_version)
       values ($1, $2, $3, $4)
       on conflict (ticket_id) do update
         set holder_email = excluded.holder_email,
             holder_name = excluded.holder_name,
             token_version = app_legacy_ticket_state.token_version + 1,
             updated_at = now()`,
      [ticket.id, email, name, ticket.tokenVersion + 1],
    );
    const row = await tx.one(
      'select token_version from app_legacy_ticket_state where ticket_id = $1', [ticket.id]);
    return row.token_version;
  }
  const row = await tx.one(
    `update app_tickets set holder_email = $2, holder_name = $3, token_version = token_version + 1
      where id = $1 returning token_version`,
    [ticket.id, email, name],
  );
  return row.token_version;
}

module.exports = {
  TICKET_SELECT,
  SEAT_ORDER,
  decorate,
  tokenFor,
  load,
  loadRaw,
  listForEvent,
  listForHolder,
  listBoughtBy,
  attachTimezones,
  resolveToken,
  setHolder,
};
