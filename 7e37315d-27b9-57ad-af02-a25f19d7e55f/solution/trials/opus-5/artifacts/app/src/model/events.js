'use strict';
const db = require('../db');
const tz = require('../tz');
const { emailNormSql, seatLabel } = require('../util');

const EVENT_SELECT = `
  select e.id, e.organization_id, e.venue_id, e.name, e.description, e.status,
         e.facility_fee_cents, e.starts_local, e.starts_fold,
         e.on_sale_local, e.on_sale_fold, e.off_sale_local, e.off_sale_fold,
         e.presale_local, e.presale_fold, e.presale_code, e.last_rescheduled_at,
         v.id as venue_id2, v.name as venue_name, v.address as venue_address,
         v.timezone as venue_timezone, v.organization_id as venue_org_id,
         o.name as organization_name
    from events e
    join venues v on v.id = e.venue_id
    join organizations o on o.id = e.organization_id
`;

function decorate(row) {
  if (!row) return null;
  const zone = row.venue_timezone;
  const startsAt = tz.legacyToInstant(zone, row.starts_local, row.starts_fold);
  const onSaleAt = row.on_sale_local ? tz.legacyToInstant(zone, row.on_sale_local, row.on_sale_fold) : null;
  const offSaleRaw = row.off_sale_local ? tz.legacyToInstant(zone, row.off_sale_local, row.off_sale_fold) : null;
  const presaleAt = row.presale_local ? tz.legacyToInstant(zone, row.presale_local, row.presale_fold) : null;
  // R5.5: sales never run past the start.
  const offSaleAt = offSaleRaw && offSaleRaw.getTime() < startsAt.getTime() ? offSaleRaw : startsAt;
  return {
    id: row.id,
    organizationId: row.organization_id,
    organizationName: row.organization_name,
    venueId: row.venue_id,
    name: row.name,
    description: row.description,
    status: row.status,
    facilityFeeCents: row.facility_fee_cents,
    startsAt,
    onSaleAt,
    offSaleAt,
    offSaleRaw,
    presaleAt,
    presaleCode: row.presale_code,
    lastRescheduledAt: row.last_rescheduled_at,
    startsLocal: row.starts_local,
    startsFold: row.starts_fold,
    venue: {
      id: row.venue_id,
      name: row.venue_name,
      address: row.venue_address,
      timezone: row.venue_timezone,
      organizationId: row.venue_org_id,
    },
  };
}

async function load(eventId, conn) {
  if (!Number.isInteger(eventId)) return null;
  const row = await (conn || db).one(`${EVENT_SELECT} where e.id = $1`, [eventId]);
  return decorate(row);
}

async function loadForOrg(orgId, eventId, conn) {
  if (!Number.isInteger(eventId)) return null;
  const row = await (conn || db).one(
    `${EVENT_SELECT} where e.id = $1 and e.organization_id = $2`, [eventId, orgId]);
  return decorate(row);
}

async function listForOrg(orgId, conn) {
  const rows = await (conn || db).rows(
    `${EVENT_SELECT} where e.organization_id = $1 order by e.starts_local desc, e.id desc`, [orgId]);
  return rows.map(decorate);
}

async function listPublished(conn) {
  const rows = await (conn || db).rows(
    `${EVENT_SELECT} where e.status in ('published','cancelled') order by e.starts_local, e.id`);
  return rows.map(decorate);
}

/** R5.4 / R19 data-sale-state */
function saleState(event, now) {
  const t = (now || new Date()).getTime();
  if (event.status === 'cancelled') return 'cancelled';
  if (event.status !== 'published') return 'not_on_sale';
  const onSale = event.onSaleAt ? event.onSaleAt.getTime() : null;
  const offSale = event.offSaleAt ? event.offSaleAt.getTime() : null;
  const presale = event.presaleAt ? event.presaleAt.getTime() : null;
  if (onSale === null) return 'not_on_sale';
  const windowStart = presale !== null ? presale : onSale;
  if (t < windowStart) return 'not_on_sale';
  if (presale !== null && t < onSale) return 'presale';
  if (offSale !== null && t >= offSale) return 'ended';
  return 'on_sale';
}

// ---------------------------------------------------------------------------
// Seat map and availability
// ---------------------------------------------------------------------------

const SEAT_STATE_SQL = `
with taken as (
  select lt.seat_id from legacy_tickets lt
    join legacy_orders lo on lo.id = lt.order_id
   where lo.event_id = $1 and lt.status in ('valid','comp')
  union
  select t.seat_id from app_tickets t
   where t.event_id = $1 and t.status in ('valid','refund_pending')
), held as (
  select os.seat_id from app_order_seats os
    join app_orders o on o.id = os.order_id
   where o.event_id = $1 and o.status = 'pending' and o.hold_expires_at > now()
  union
  select wos.seat_id from app_waitlist_offer_seats wos
    join app_waitlist_offers wo on wo.id = wos.offer_id
    join app_waitlist_entries we on we.id = wo.entry_id
   where we.event_id = $1 and wo.status = 'open' and wo.expires_at > now()
)
select s.id as seat_id, s.row_label, s.seat_number, s.accessible,
       sec.id as section_id, sec.code as section_code, sec.name as section_name,
       ep.price_cents,
       (tk.seat_id is not null) as sold,
       (h.seat_id is not null) as held
  from seats s
  join sections sec on sec.id = s.section_id
  left join taken tk on tk.seat_id = s.id
  left join held h on h.seat_id = s.id
  left join event_prices ep on ep.event_id = $1 and ep.section_id = sec.id
 where sec.venue_id = $2
 order by sec.code, s.row_label, s.seat_number
`;

/**
 * Full seat map of an event with each seat's status
 * (available | held | sold | waitlist).
 */
async function seatMap(event, conn, viewerUserId) {
  const runner = conn || db;
  const [seatRows, waitingRows, mineRows] = await Promise.all([
    runner.rows(SEAT_STATE_SQL, [event.id, event.venueId]),
    runner.rows(
      `select section_id, count(*)::int as waiting
         from app_waitlist_entries where event_id = $1 and status = 'waiting'
        group by section_id`,
      [event.id],
    ),
    viewerUserId
      ? runner.rows(
        `select section_id, quantity, status from app_waitlist_entries
          where event_id = $1 and user_id = $2 and status in ('waiting','offered')
          order by id`,
        [event.id, viewerUserId],
      )
      : Promise.resolve([]),
  ]);

  const waiting = new Map(waitingRows.map((r) => [r.section_id, r.waiting]));
  const mine = new Map();
  for (const r of mineRows) if (!mine.has(r.section_id)) mine.set(r.section_id, r);

  const sections = [];
  let current = null;
  for (const r of seatRows) {
    if (!current || current.id !== r.section_id) {
      current = {
        id: r.section_id,
        code: r.section_code,
        name: r.section_name,
        priceCents: r.price_cents === null || r.price_cents === undefined ? null : r.price_cents,
        seats: [],
        rows: [],
        availableCount: 0,
        soldCount: 0,
        heldCount: 0,
        capacity: 0,
        waitingCount: waiting.get(r.section_id) || 0,
        myWaitlist: mine.get(r.section_id) || null,
      };
      sections.push(current);
    }
    const reserved = !r.sold && !r.held && !r.accessible && current.waitingCount > 0;
    let status;
    if (r.sold) status = 'sold';
    else if (r.held) status = 'held';
    else if (reserved) status = 'waitlist';
    else status = 'available';
    const seat = {
      id: r.seat_id,
      sectionId: r.section_id,
      sectionCode: r.section_code,
      rowLabel: r.row_label,
      seatNumber: r.seat_number,
      accessible: r.accessible,
      label: seatLabel(r.section_code, r.row_label, r.seat_number),
      status,
      priceCents: current.priceCents,
    };
    current.seats.push(seat);
    current.capacity++;
    if (status === 'available') current.availableCount++;
    if (status === 'sold') current.soldCount++;
    if (status === 'held') current.heldCount++;
    let rowGroup = current.rows[current.rows.length - 1];
    if (!rowGroup || rowGroup.label !== r.row_label) {
      rowGroup = { label: r.row_label, seats: [] };
      current.rows.push(rowGroup);
    }
    rowGroup.seats.push(seat);
  }
  return sections;
}

/** Seats of an event keyed by label, with prices — used when validating holds. */
async function seatsByLabel(event, conn) {
  const sections = await seatMap(event, conn);
  const map = new Map();
  for (const sec of sections) for (const seat of sec.seats) map.set(seat.label, seat);
  return map;
}

/**
 * R6.3 per-buyer limit: non-refunded tickets of orders this address bought
 * (old platform included) plus seats in their unexpired pending holds.
 */
async function buyerTicketCount(conn, eventId, userId, emailNorm, excludeOrderId) {
  const runner = conn || db;
  const row = await runner.one(
    `select
      (select count(*) from app_tickets t
         join app_orders o on o.id = t.order_id
        where t.event_id = $1 and o.buyer_user_id = $2 and t.status <> 'refunded')
    + (select count(*) from legacy_tickets lt
         join legacy_orders lo on lo.id = lt.order_id
        where lo.event_id = $1 and ${emailNormSql('lo.buyer_email')} = $3
          and lt.status <> 'refunded')
    + (select count(*) from app_order_seats os
         join app_orders o on o.id = os.order_id
        where o.event_id = $1 and o.buyer_user_id = $2
          and o.status = 'pending' and o.hold_expires_at > now()
          and ($4::bigint is null or o.id <> $4::bigint))
      as n`,
    [eventId, userId, emailNorm, excludeOrderId === undefined ? null : excludeOrderId],
  );
  return Number(row ? row.n : 0);
}

/** True when the event has any ticket sold by the old platform (R10.6). */
async function hasLegacyTickets(eventId, conn) {
  const row = await (conn || db).one(
    `select 1 as x from legacy_tickets lt join legacy_orders lo on lo.id = lt.order_id
      where lo.event_id = $1 limit 1`,
    [eventId],
  );
  return !!row;
}

module.exports = {
  EVENT_SELECT,
  decorate,
  load,
  loadForOrg,
  listForOrg,
  listPublished,
  saleState,
  seatMap,
  seatsByLabel,
  buyerTicketCount,
  hasLegacyTickets,
};
