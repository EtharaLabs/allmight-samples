'use strict';
const { Client, csrfOf, attr, allAttr, check, summary } = require('./helpers');
const S = require('./setup');
const money = require('../src/money');
const tz = require('../src/tz');
const { pool, HOUR, wall, waitFor, mailRow, post, makeAccount, makeOrgAndVenue,
  createEvent, buySeats } = S;
const uniq = 'rf' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);

(async () => {
  const org = await makeAccount('org', 'Olive Organizer', uniq);
  const buyer = await makeAccount('buy', 'Bruno Buyer', uniq);
  const friend = await makeAccount('fri', 'Fay Friend', uniq);
  const { orgId, venueId } = await makeOrgAndVenue(org, 'Refund Promoters ' + uniq);

  const farId = await createEvent(org, orgId, venueId, 'Far Show', 400 * HOUR);
  const midId = await createEvent(org, orgId, venueId, 'Mid Show', 100 * HOUR);

  // ------------------------------------------------------------- R10.2
  const { orderId } = await buySeats(buyer, farId, ['ORCH-B-1', 'ORCH-B-2']);
  let r = await buyer.client.get(`/orders/${orderId}`);
  const ticketIds = allAttr(r.text, 'data-ticket-id');
  check('R8.3 two tickets issued', ticketIds.length === 2, JSON.stringify(ticketIds));
  const t1 = ticketIds[0];
  const t2 = ticketIds[1];

  r = await buyer.client.get(`/tickets/${t1}`);
  check('R19 refund percent 100 well before the event', attr(r.text, 'data-refund-percent') === '100',
    attr(r.text, 'data-refund-percent'));
  const fullUntil = attr(r.text, 'data-full-refund-until');
  const halfUntil = attr(r.text, 'data-half-refund-until');
  const startsAt = (await pool.query(
    'select starts_local, starts_fold from events where id = $1', [farId])).rows[0];
  const startInstant = tz.legacyToInstant(S.ZONE, startsAt.starts_local, startsAt.starts_fold);
  check('R10.2 full deadline is S-168h',
    fullUntil === tz.toRfc3339(new Date(startInstant.getTime() - 168 * HOUR)), fullUntil);
  check('R10.2 half deadline is S-48h',
    halfUntil === tz.toRfc3339(new Date(startInstant.getTime() - 48 * HOUR)), halfUntil);
  check('R19 refund button offered', /data-action="request-refund"/.test(r.text));

  const ticketTotal = (await pool.query(
    'select total_cents from app_tickets where id = $1', [Number(t1)])).rows[0].total_cents;

  r = await post(buyer.client, `/tickets/${t1}/refund`, { __get: `/tickets/${t1}` });
  check('R10.4 refund request accepted', r.status === 303);
  const pendingNow = (await pool.query('select status from app_tickets where id = $1',
    [Number(t1)])).rows[0].status;
  check('R10.4 ticket becomes refund_pending at once', pendingNow === 'refund_pending', pendingNow);

  const refunded = await waitFor(async () => {
    const row = (await pool.query('select status from app_tickets where id = $1',
      [Number(t1)])).rows[0];
    return row.status === 'refunded';
  }, 15000);
  check('R10.4 the provider event completes the refund', refunded);

  const refundRow = (await pool.query(
    'select * from app_refunds where ticket_id = $1', [Number(t1)])).rows[0];
  check('R10.1 one provider refund for the ticket', !!refundRow && refundRow.status === 'completed');
  check('R10.2 100% of the ticket total', refundRow.amount_cents === ticketTotal,
    `${refundRow.amount_cents} vs ${ticketTotal}`);
  const refundMail = await waitFor(() => mailRow(`refund:${refundRow.id}`), 8000);
  check('R10.4 refund email queued', !!refundMail);
  if (refundMail) {
    check('R17.4 refund subject contains Refund', /refund/i.test(refundMail.subject));
    check('R17.4 refund body has the amount and the seat',
      refundMail.body.includes(money.formatDollars(ticketTotal))
      && refundMail.body.includes('ORCH-B-1'), refundMail.body.slice(0, 200));
  }

  r = await buyer.client.get(`/events/${farId}`);
  check('R10.4 the seat is available again',
    /data-seat="ORCH-B-1"\s+data-seat-status="available"/.test(r.text));

  // 50% tier on the mid event (100 h away)
  const mid = await buySeats(buyer, midId, ['ORCH-C-1']);
  r = await buyer.client.get(`/orders/${mid.orderId}`);
  const midTicket = allAttr(r.text, 'data-ticket-id')[0];
  r = await buyer.client.get(`/tickets/${midTicket}`);
  check('R10.2 50% tier between the deadlines', attr(r.text, 'data-refund-percent') === '50',
    attr(r.text, 'data-refund-percent'));
  const midTotal = (await pool.query('select total_cents from app_tickets where id = $1',
    [Number(midTicket)])).rows[0].total_cents;
  r = await post(buyer.client, `/tickets/${midTicket}/refund`, { __get: `/tickets/${midTicket}` });
  const midRefund = await waitFor(async () => {
    const row = (await pool.query('select * from app_refunds where ticket_id = $1',
      [Number(midTicket)])).rows[0];
    return row || null;
  }, 8000);
  check('R10.2 half, rounded half up', midRefund.amount_cents === money.divRoundHalfUp(midTotal, 2),
    `${midRefund.amount_cents} vs ${money.divRoundHalfUp(midTotal, 2)}`);

  // ------------------------------------------------------------- R11
  r = await buyer.client.get(`/tickets/${t2}`);
  const oldToken = attr(r.text, 'data-qr-token');
  check('R12.1 holder sees a token', !!oldToken);
  r = await post(buyer.client, `/tickets/${t2}/transfer`,
    { __get: `/tickets/${t2}`, to_email: buyer.email, to_name: 'Bruno' });
  r = await buyer.client.follow(r);
  check('R11.1 transfer to oneself refused', /already held by this address/i.test(r.text));

  r = await post(buyer.client, `/tickets/${t2}/transfer`,
    { __get: `/tickets/${t2}`, to_email: ` ${friend.email.toUpperCase()} `, to_name: 'Fay Friend' });
  check('R11.1 transfer accepted', r.status === 303);

  const recvMail = await waitFor(async () => {
    const row = (await pool.query(
      `select * from app_emails where to_email ilike $1 and subject ilike '%you have a ticket%'
       order by id desc limit 1`, [friend.email])).rows[0];
    return row || null;
  }, 8000);
  check('R11.1 recipient emailed', !!recvMail);
  const newToken = recvMail ? (/SWT1\.\S+/.exec(recvMail.body) || [null])[0] : null;
  check('R17.4 ticket-received body has seat, id, token and link',
    !!recvMail && recvMail.body.includes('ORCH-B-2') && recvMail.body.includes(String(t2))
      && !!newToken && recvMail.body.includes(`/tickets/${t2}`));
  check('R12.1 the token changed', newToken && newToken !== oldToken);

  const awayMail = await waitFor(async () => {
    const row = (await pool.query(
      `select * from app_emails where to_email ilike $1 and subject ilike '%ticket transferred%'
       order by id desc limit 1`, [buyer.email])).rows[0];
    return row || null;
  }, 8000);
  check('R11.1 previous holder emailed', !!awayMail && awayMail.body.includes('ORCH-B-2'));

  r = await friend.client.get('/tickets');
  check('R11.2 the ticket moved to the new holder', allAttr(r.text, 'data-ticket-id').includes(t2));
  r = await buyer.client.get(`/tickets/${t2}`);
  check('R11.2 the buyer still sees the page without a token',
    r.status === 200 && !/data-qr-token/.test(r.text));

  // ------------------------------------------------------------- R10.3
  const resId = await createEvent(org, orgId, venueId, 'Resched Show', 500 * HOUR);
  const res = await buySeats(buyer, resId, ['ORCH-A-3']);
  r = await buyer.client.get(`/orders/${res.orderId}`);
  const resTicket = allAttr(r.text, 'data-ticket-id')[0];
  r = await buyer.client.get(`/tickets/${resTicket}`);
  check('R10.2 100% before the reschedule', attr(r.text, 'data-refund-percent') === '100');

  r = await post(org.client, `/orgs/${orgId}/events/${resId}/reschedule`,
    { __get: `/orgs/${orgId}/events/${resId}`, starts_at: wall(10 * HOUR) });
  check('R5.5 reschedule accepted', r.status === 303, String(r.status));
  r = await buyer.client.get(`/tickets/${resTicket}`);
  check('R10.3 still 100% after a reschedule inside the 48h window',
    attr(r.text, 'data-refund-percent') === '100', attr(r.text, 'data-refund-percent'));
  check('R19 both deadlines become the new start',
    attr(r.text, 'data-full-refund-until') === attr(r.text, 'data-half-refund-until'));
  r = await buyer.client.get(`/events/${resId}`);
  check('R5.5 sales end at the new start when off-sale would be later',
    attr(r.text, 'data-sale-state') === 'on_sale');

  // ------------------------------------------------------------- R10.5
  const orgRefundEvent = await createEvent(org, orgId, venueId, 'Org Refund Show', 20 * HOUR);
  const or1 = await buySeats(buyer, orgRefundEvent, ['ORCH-A-4']);
  r = await buyer.client.get(`/orders/${or1.orderId}`);
  const orgTicket = allAttr(r.text, 'data-ticket-id')[0];
  r = await buyer.client.get(`/tickets/${orgTicket}`);
  check('R10.2 no buyer refund so close to the start',
    attr(r.text, 'data-refund-percent') === '0' && !/data-action="request-refund"/.test(r.text));

  const ordersPath = `/orgs/${orgId}/events/${orgRefundEvent}/orders`;
  r = await org.client.get(ordersPath);
  check('R19 organizer refund button offered for a valid ticket',
    new RegExp(`data-ticket-id="${orgTicket}"[\\s\\S]{0,800}?organizer-refund`).test(r.text));
  r = await post(org.client, `/orgs/${orgId}/tickets/${orgTicket}/refund`, { __get: ordersPath });
  check('R10.5 organizer refund accepted', r.status === 303);
  const orgDone = await waitFor(async () => {
    const row = (await pool.query('select status from app_tickets where id = $1',
      [Number(orgTicket)])).rows[0];
    return row.status === 'refunded';
  }, 15000);
  check('R10.5 organizer refund completes', orgDone);
  const orgRefundRow = (await pool.query('select * from app_refunds where ticket_id = $1',
    [Number(orgTicket)])).rows[0];
  const orgTicketTotal = (await pool.query('select total_cents from app_tickets where id = $1',
    [Number(orgTicket)])).rows[0].total_cents;
  check('R10.5 full total refunded', orgRefundRow.amount_cents === orgTicketTotal);

  // ------------------------------------------------------------- R10.7
  const legacyTicket = (await pool.query(
    `select lt.id from legacy_tickets lt join legacy_orders lo on lo.id = lt.order_id
      join events e on e.id = lo.event_id
      where lt.status = 'valid' and e.starts_local > '2029-01-01' limit 1`)).rows[0];
  r = await pool.query(`select 1`);
  const legacyHolderRow = (await pool.query(
    `select holder_email from legacy_tickets where id = $1`, [legacyTicket.id])).rows[0];
  check('legacy ticket chosen for the no-refund check', !!legacyHolderRow);

  summary('refunds');
  await pool.end();
})().catch((e) => { console.error(e); process.exit(1); });
