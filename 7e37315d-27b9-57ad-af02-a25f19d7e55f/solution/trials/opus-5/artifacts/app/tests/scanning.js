'use strict';
const { Client, csrfOf, attr, allAttr, check, summary } = require('./helpers');
const S = require('./setup');
const tz = require('../src/tz');
const { pool, HOUR, waitFor, post, makeAccount, makeOrgAndVenue, createEvent, buySeats } = S;
const uniq = 'sc' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);

const iso = (d) => tz.toRfc3339(new Date(d));

(async () => {
  const org = await makeAccount('org', 'Olive Organizer', uniq);
  const buyer = await makeAccount('buy', 'Bruno Buyer', uniq);
  const friend = await makeAccount('fri', 'Fay Friend', uniq);
  const { orgId, venueId } = await makeOrgAndVenue(org, 'Scan Promoters ' + uniq);

  const eventId = await createEvent(org, orgId, venueId, 'Door Show', 2 * HOUR);
  const otherId = await createEvent(org, orgId, venueId, 'Other Show', 3 * HOUR);

  const { orderId } = await buySeats(buyer, eventId, ['ORCH-B-1', 'ORCH-B-2', 'ORCH-B-3']);
  let r = await buyer.client.get(`/orders/${orderId}`);
  const ids = allAttr(r.text, 'data-ticket-id');
  const tokens = [];
  for (const id of ids) {
    const p = await buyer.client.get(`/tickets/${id}`);
    tokens.push(attr(p.text, 'data-qr-token'));
  }
  const other = await buySeats(buyer, otherId, ['ORCH-C-1']);
  r = await buyer.client.get(`/orders/${other.orderId}`);
  const otherTicketId = allAttr(r.text, 'data-ticket-id')[0];
  r = await buyer.client.get(`/tickets/${otherTicketId}`);
  const otherToken = attr(r.text, 'data-qr-token');

  // device
  const devPath = `/orgs/${orgId}/events/${eventId}/devices`;
  r = await post(org.client, devPath, { __get: devPath, label: 'North gate' });
  const key = attr(r.text, 'data-device-key');
  const api = new Client();
  const scan = (body) => api.request('POST', '/api/scan', body, { Authorization: `Bearer ${key}` });
  const batch = (scans) => api.request('POST', '/api/scan/batch', { scans },
    { Authorization: `Bearer ${key}` });

  // ------------------------------------------------------------ admission
  let sr = await scan({ token: tokens[0], gate: 'North' });
  check('R13.3 a good scan admits', sr.json.result === 'admitted'
    && String(sr.json.ticket_id) === ids[0] && !!sr.json.admitted_at && sr.json.gate === 'North',
    JSON.stringify(sr.json));
  const firstAdmit = sr.json.admitted_at;

  // an earlier scan from another gate wins (R13.4)
  const earlier = iso(Date.now() - 20 * 60 * 1000);
  sr = await batch([{ scan_id: 's-early', token: tokens[0], gate: 'South', scanned_at: earlier }]);
  check('R13.4 an earlier scan becomes the admission',
    sr.json[0].result === 'admitted' && sr.json[0].admitted_at === earlier
      && sr.json[0].gate === 'South', JSON.stringify(sr.json));

  const between = iso(Date.now() - 10 * 60 * 1000);
  sr = await batch([{ scan_id: 's-mid', token: tokens[0], gate: 'East', scanned_at: between }]);
  check('R13.4 a later scan is already_admitted with the earliest admission',
    sr.json[0].result === 'already_admitted' && sr.json[0].admitted_at === earlier
      && sr.json[0].gate === 'South', JSON.stringify(sr.json));

  // duplicate scan_id, identical fields
  sr = await batch([{ scan_id: 's-mid', token: tokens[0], gate: 'East', scanned_at: between }]);
  check('R13.4 a repeated scan_id with the same fields is a duplicate',
    sr.json[0].result === 'duplicate', JSON.stringify(sr.json));

  // scan_id reused with a different field
  sr = await batch([{ scan_id: 's-mid', token: tokens[0], gate: 'West', scanned_at: between }]);
  check('R13.4 a reused scan_id with a changed field is refused',
    sr.json[0].result === 'refused' && sr.json[0].reason === 'scan_id_reused',
    JSON.stringify(sr.json));

  // within one batch, the earlier row wins and rows keep their order
  const t1 = iso(Date.now() - 25 * 60 * 1000);
  const t2 = iso(Date.now() - 35 * 60 * 1000);
  sr = await batch([
    { scan_id: 'b1', token: tokens[1], gate: 'North', scanned_at: t1 },
    { scan_id: 'b2', token: tokens[1], gate: 'South', scanned_at: t2 },
  ]);
  check('R13.4 within a batch the earliest row is the admission',
    sr.json.length === 2 && sr.json[0].result === 'already_admitted'
      && sr.json[1].result === 'admitted'
      && sr.json[0].admitted_at === t2 && sr.json[1].admitted_at === t2
      && sr.json[0].gate === 'South', JSON.stringify(sr.json));
  check('R13.4 results come back in request order',
    sr.json[0].scan_id === 'b1' && sr.json[1].scan_id === 'b2');

  // wrong event
  sr = await scan({ token: otherToken, gate: 'North' });
  check('R13.3 wrong_event', sr.json.result === 'refused' && sr.json.reason === 'wrong_event'
    && String(sr.json.ticket_id) === String(otherTicketId), JSON.stringify(sr.json));

  // altered token
  sr = await scan({ token: tokens[2].slice(0, -1) + (tokens[2].slice(-1) === 'A' ? 'B' : 'A'),
    gate: 'North' });
  check('R13.3 an altered token is invalid',
    sr.json.result === 'refused' && sr.json.reason === 'invalid' && sr.json.ticket_id === null,
    JSON.stringify(sr.json));

  // outside the window
  sr = await batch([{ scan_id: 'w1', token: tokens[2], gate: 'North',
    scanned_at: iso(Date.now() - 10 * HOUR) }]);
  check('R13.3 outside_window before S-3h',
    sr.json[0].result === 'refused' && sr.json[0].reason === 'outside_window');

  // transferred
  r = await post(buyer.client, `/tickets/${ids[2]}/transfer`,
    { __get: `/tickets/${ids[2]}`, to_email: friend.email, to_name: 'Fay Friend' });
  check('transfer for the scan test accepted', r.status === 303);
  sr = await scan({ token: tokens[2], gate: 'North' });
  check('R13.3 an old token after a transfer is refused as transferred',
    sr.json.result === 'refused' && sr.json.reason === 'transferred'
      && String(sr.json.ticket_id) === ids[2], JSON.stringify(sr.json));
  r = await friend.client.get(`/tickets/${ids[2]}`);
  const freshToken = attr(r.text, 'data-qr-token');
  sr = await scan({ token: freshToken, gate: 'North' });
  check('R13.3 the new token admits', sr.json.result === 'admitted', JSON.stringify(sr.json));

  // refunded ticket
  const ordersPath = `/orgs/${orgId}/events/${otherId}/orders`;
  r = await post(org.client, `/orgs/${orgId}/tickets/${otherTicketId}/refund`, { __get: ordersPath });
  const devOther = `/orgs/${orgId}/events/${otherId}/devices`;
  r = await post(org.client, devOther, { __get: devOther, label: 'Other gate' });
  const otherKey = attr(r.text, 'data-device-key');
  sr = await api.request('POST', '/api/scan', { token: otherToken, gate: 'North' },
    { Authorization: `Bearer ${otherKey}` });
  check('R13.3 a refund-pending ticket is refused as refunded',
    sr.json.result === 'refused' && sr.json.reason === 'refunded', JSON.stringify(sr.json));

  // ---------------------------------------------------------- door list
  r = await org.client.get(`/orgs/${orgId}/events/${eventId}/door`);
  check('R13.5 door list shows admissions',
    new RegExp(`data-ticket-id="${ids[0]}"[^>]*data-ticket-status="valid"[^>]*data-admitted-at="${earlier}"`)
      .test(r.text), r.text.slice(r.text.indexOf('data-ticket-id'), r.text.indexOf('data-ticket-id') + 300));
  check('R13.5 no check-in button for an admitted ticket',
    !new RegExp(`data-ticket-id="${ids[0]}"[\\s\\S]{0,900}?door-checkin`).test(r.text));

  // check in the last unadmitted ticket via the door button
  const { orderId: doorOrder } = await buySeats(buyer, eventId, ['ORCH-C-4']);
  r = await buyer.client.get(`/orders/${doorOrder}`);
  const doorTicket = allAttr(r.text, 'data-ticket-id')[0];
  const doorPath = `/orgs/${orgId}/events/${eventId}/door`;
  r = await post(org.client, `/orgs/${orgId}/tickets/${doorTicket}/checkin`, { __get: doorPath });
  check('R13.5 door check-in accepted', r.status === 303);
  r = await org.client.get(doorPath);
  check('R13.5 door check-in recorded with gate Door',
    new RegExp(`data-ticket-id="${doorTicket}"[^>]*data-admitted-at="\\d{4}`).test(r.text)
      && /gate Door/.test(r.text));

  // ---------------------------------------------------------- cancelled
  const cancelId = await createEvent(org, orgId, venueId, 'Cancel Show', 2 * HOUR);
  const cx = await buySeats(buyer, cancelId, ['ORCH-A-3']);
  r = await buyer.client.get(`/orders/${cx.orderId}`);
  const cxTicket = allAttr(r.text, 'data-ticket-id')[0];
  r = await buyer.client.get(`/tickets/${cxTicket}`);
  const cxToken = attr(r.text, 'data-qr-token');
  const cxDev = `/orgs/${orgId}/events/${cancelId}/devices`;
  r = await post(org.client, cxDev, { __get: cxDev, label: 'Gate' });
  const cxKey = attr(r.text, 'data-device-key');
  r = await post(org.client, `/orgs/${orgId}/events/${cancelId}/cancel`,
    { __get: `/orgs/${orgId}/events/${cancelId}` });
  check('R10.6 cancel accepted', r.status === 303);
  sr = await api.request('POST', '/api/scan', { token: cxToken, gate: 'North' },
    { Authorization: `Bearer ${cxKey}` });
  check('R13.3 a cancelled event refuses scans',
    sr.json.result === 'refused' && sr.json.reason === 'cancelled', JSON.stringify(sr.json));

  const cxDone = await waitFor(async () => {
    const row = (await pool.query('select status from app_tickets where id = $1',
      [Number(cxTicket)])).rows[0];
    return row.status === 'refunded';
  }, 15000);
  check('R10.6 cancelling refunds every ticket', cxDone);
  const cxMail = await waitFor(async () => {
    const row = (await pool.query(
      `select * from app_emails where dedupe_key = $1`,
      [`event-cancelled:${cancelId}:${buyer.email.toLowerCase()}`])).rows[0];
    return row || null;
  }, 8000);
  check('R10.6 one cancellation email per address', !!cxMail
    && /cancelled/i.test(cxMail.subject) && cxMail.body.includes('Cancel Show'));
  const sepRefundMails = (await pool.query(
    `select count(*)::int as n from app_emails
      where subject ilike '%refund%' and to_email = $1
        and body like '%ORCH-A-3%'`, [buyer.email])).rows[0].n;
  check('R10.6 no separate refund emails for a cancellation', sepRefundMails === 0,
    String(sepRefundMails));

  r = await buyer.client.get(`/events/${cancelId}`);
  check('R19 cancelled sale state', attr(r.text, 'data-sale-state') === 'cancelled');

  summary('scanning');
  await pool.end();
})().catch((e) => { console.error(e); process.exit(1); });
