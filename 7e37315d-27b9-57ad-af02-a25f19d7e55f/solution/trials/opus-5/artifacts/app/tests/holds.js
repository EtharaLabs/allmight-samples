'use strict';
const crypto = require('crypto');
const fs = require('fs');
const { Client, csrfOf, attr, allAttr, check, summary } = require('./helpers');
const S = require('./setup');
const config = require('../src/config');
const { pool, HOUR, wall, waitFor, mailRow, post, makeAccount, makeOrgAndVenue,
  createEvent, buySeats } = S;
const uniq = 'hd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);

const SECRET = fs.readFileSync(config.paymentsWebhookSigningFile, 'utf8').trim();
function signedPost(client, payload, opts) {
  const body = JSON.stringify(payload);
  const t = Math.floor(((opts && opts.now) || Date.now()) / 1000);
  const sig = crypto.createHmac('sha256', (opts && opts.secret) || SECRET)
    .update(`${t}.${body}`).digest('hex');
  return client.request('POST', '/webhooks/payments', body, {
    'Content-Type': 'application/json',
    'Stripe-Signature': `t=${t},v1=${sig}`,
  });
}
function sessionCompleted(sessionId, orderId, amount, paymentIntent) {
  return {
    id: 'evt_' + crypto.randomUUID().replace(/-/g, ''),
    type: 'checkout.session.completed',
    data: { object: {
      id: sessionId, object: 'checkout.session', mode: 'payment', status: 'complete',
      payment_status: 'paid', amount_total: amount, currency: 'usd',
      metadata: { order_id: String(orderId) }, payment_intent: paymentIntent,
    } },
  };
}

(async () => {
  check('short hold TTL in use for this run', config.holdTtlSeconds <= 20,
    String(config.holdTtlSeconds));

  const org = await makeAccount('org', 'Olive Organizer', uniq);
  const buyer = await makeAccount('buy', 'Bruno Buyer', uniq);
  const rival = await makeAccount('riv', 'Rita Rival', uniq);
  const { orgId, venueId } = await makeOrgAndVenue(org, 'Hold Promoters ' + uniq);
  const eventId = await createEvent(org, orgId, venueId, 'Hold Show', 400 * HOUR);

  // --------------------------------------------------------------- R6.3
  let r = await post(buyer.client, `/events/${eventId}/hold`, {
    __get: `/events/${eventId}`,
    seats: ['ORCH-A-3', 'ORCH-A-4', 'ORCH-B-1', 'ORCH-B-2', 'ORCH-B-3', 'ORCH-B-4', 'ORCH-C-1'],
  });
  r = await buyer.client.follow(r);
  check('R6.1 more than 6 seats refused', /at most 6 seats/i.test(r.text));

  r = await post(buyer.client, `/events/${eventId}/hold`, {
    __get: `/events/${eventId}`,
    seats: ['ORCH-A-3', 'ORCH-A-4', 'ORCH-B-1', 'ORCH-B-2', 'ORCH-B-3', 'ORCH-B-4'],
  });
  check('R6.1 six seats held', r.status === 303, String(r.status));
  const sixPath = r.headers.location;
  const sixId = Number(sixPath.split('/').pop());

  r = await post(buyer.client, `/events/${eventId}/hold`,
    { __get: `/events/${eventId}`, seats: ['ORCH-C-1'] });
  r = await buyer.client.follow(r);
  check('R6.3 the per-buyer limit blocks a seventh seat', /limit 6|6 tickets/i.test(r.text),
    r.text.slice(r.text.indexOf('flash'), r.text.indexOf('flash') + 200));

  // seats taken by someone else
  r = await post(rival.client, `/events/${eventId}/hold`,
    { __get: `/events/${eventId}`, seats: ['ORCH-A-3'] });
  r = await rival.client.follow(r);
  check('R6.1 a held seat cannot be taken twice', /on hold for someone else/i.test(r.text));

  // --------------------------------------------------------------- R6.2
  r = await post(buyer.client, `/orders/${sixId}/release`, { __get: sixPath });
  check('R6.2 release accepted', r.status === 303);
  r = await buyer.client.get(sixPath);
  check('R6.2 released order status', attr(r.text, 'data-order-status') === 'released');
  r = await rival.client.get(`/events/${eventId}`);
  check('R6.2 released seats are available again',
    /data-seat="ORCH-A-3"\s+data-seat-status="available"/.test(r.text));

  // hold expiry
  r = await post(buyer.client, `/events/${eventId}/hold`,
    { __get: `/events/${eventId}`, seats: ['ORCH-A-3', 'ORCH-A-4'] });
  const expPath = r.headers.location;
  const expId = Number(expPath.split('/').pop());
  r = await post(buyer.client, `/orders/${expId}/pay`, { __get: expPath });
  check('R8.1 pay produced a session', r.status === 303);
  const payUrl = r.headers.location;
  const sessionRow = (await pool.query(
    'select checkout_session_id from app_orders where id = $1', [expId])).rows[0];

  await new Promise((res) => setTimeout(res, (config.holdTtlSeconds + 2) * 1000));
  r = await buyer.client.get(expPath);
  check('R6.2 an expired hold shows as expired at once',
    attr(r.text, 'data-order-status') === 'expired', attr(r.text, 'data-order-status'));
  r = await rival.client.get(`/events/${eventId}`);
  check('R6.2 the seats are free again',
    /data-seat="ORCH-A-3"\s+data-seat-status="available"/.test(r.text));

  const expiredAtProvider = await waitFor(async () => {
    const res = await new Client().get(
      `${config.paymentsApiUrl}/v1/checkout/sessions/${sessionRow.checkout_session_id}`);
    return res.json && res.json.status === 'expired';
  }, 30000);
  check('R8.4 the checkout session is expired at the provider', expiredAtProvider);

  // ------------------------------------------------- R8.4 late payment, seats free
  const latePay = sessionCompleted(sessionRow.checkout_session_id, expId, 9999, 'pi_late_' + uniq);
  let wr = await signedPost(new Client(), latePay);
  check('R8.2 a verified webhook is accepted', wr.status === 200, String(wr.status));
  const lateOk = await waitFor(async () => {
    const row = (await pool.query('select status from app_orders where id = $1', [expId])).rows[0];
    return row.status === 'paid';
  }, 8000);
  check('R8.4 a late payment is honoured while the seats are still free', lateOk);

  // the same delivery again changes nothing
  const ticketsBefore = (await pool.query(
    'select count(*)::int as n from app_tickets where order_id = $1', [expId])).rows[0].n;
  wr = await signedPost(new Client(), latePay);
  const ticketsAfter = (await pool.query(
    'select count(*)::int as n from app_tickets where order_id = $1', [expId])).rows[0].n;
  check('R8.3 a repeated event issues nothing more', ticketsBefore === ticketsAfter
    && ticketsBefore === 2, `${ticketsBefore}/${ticketsAfter}`);

  // ------------------------------------------- R8.4 late payment, seats gone
  r = await post(rival.client, `/events/${eventId}/hold`,
    { __get: `/events/${eventId}`, seats: ['ORCH-C-1', 'ORCH-C-2'] });
  const gonePath = r.headers.location;
  const goneId = Number(gonePath.split('/').pop());
  r = await post(rival.client, `/orders/${goneId}/pay`, { __get: gonePath });
  const goneSession = (await pool.query(
    'select checkout_session_id from app_orders where id = $1', [goneId])).rows[0].checkout_session_id;
  await new Promise((res) => setTimeout(res, (config.holdTtlSeconds + 2) * 1000));
  // someone else takes the seats in the meantime
  await buySeats(buyer, eventId, ['ORCH-C-1', 'ORCH-C-2']);
  wr = await signedPost(new Client(), sessionCompleted(goneSession, goneId, 8543, 'pi_gone_' + uniq));
  check('R8.2 the webhook was accepted', wr.status === 200);
  const gone = await waitFor(async () => {
    const row = (await pool.query('select status from app_orders where id = $1', [goneId])).rows[0];
    return row.status === 'unavailable';
  }, 8000);
  check('R8.4 the order becomes unavailable when the seats are gone', gone);
  const lateRefund = await waitFor(async () => {
    const row = (await pool.query(
      `select * from app_refunds where order_id = $1 and ticket_id is null`, [goneId])).rows[0];
    return row || null;
  }, 8000);
  check('R8.4 one refund of the whole payment', !!lateRefund && lateRefund.amount_cents === 8543,
    JSON.stringify(lateRefund && lateRefund.amount_cents));
  const lateMail = await waitFor(() => mailRow(`late-payment:${goneId}`), 8000);
  check('R8.4 the buyer is told the seats were gone', !!lateMail
    && /seats no longer available/i.test(lateMail.subject)
    && lateMail.body.includes('$85.43'), lateMail && lateMail.subject);

  // ---------------------------------------------------------------- R8.2
  const badSig = await new Client().request('POST', '/webhooks/payments',
    JSON.stringify(sessionCompleted('cs_x', 1, 100, 'pi_x')),
    { 'Content-Type': 'application/json', 'Stripe-Signature': 't=1,v1=deadbeef' });
  check('R8.2 a bad signature answers 400', badSig.status === 400, String(badSig.status));
  const noSig = await new Client().request('POST', '/webhooks/payments', '{}',
    { 'Content-Type': 'application/json' });
  check('R8.2 no signature answers 400', noSig.status === 400);
  const stale = await signedPost(new Client(), sessionCompleted('cs_y', 1, 100, 'pi_y'),
    { now: Date.now() - 400 * 1000 });
  check('R8.2 a stale timestamp answers 400', stale.status === 400);
  const wrongKey = await signedPost(new Client(), sessionCompleted('cs_z', 1, 100, 'pi_z'),
    { secret: 'whsec_wrong' });
  check('R8.2 a wrong signing key answers 400', wrongKey.status === 400);

  // ---------------------------------------------------------------- R5.4
  const presaleId = await createEvent(org, orgId, venueId, 'Presale Show', 500 * HOUR, {
    on_sale_at: wall(48 * HOUR), presale_at: wall(-HOUR), presale_code: 'early2027',
  });
  r = await buyer.client.get(`/events/${presaleId}`);
  check('R19 presale sale state', attr(r.text, 'data-sale-state') === 'presale',
    attr(r.text, 'data-sale-state'));
  r = await post(buyer.client, `/events/${presaleId}/hold`,
    { __get: `/events/${presaleId}`, seats: ['ORCH-A-3'] });
  r = await buyer.client.follow(r);
  check('R5.4 a presale hold without the code is refused', /presale code/i.test(r.text));
  r = await post(buyer.client, `/events/${presaleId}/hold`,
    { __get: `/events/${presaleId}`, seats: ['ORCH-A-3'], presale_code: '  Early2027 ' });
  check('R5.4 the presale code (any case, trimmed) works', r.status === 303
    && /^\/orders\//.test(r.headers.location || ''), String(r.status));

  const notYetId = await createEvent(org, orgId, venueId, 'Future Sale', 600 * HOUR, {
    on_sale_at: wall(48 * HOUR),
  });
  r = await buyer.client.get(`/events/${notYetId}`);
  check('R19 not_on_sale state', attr(r.text, 'data-sale-state') === 'not_on_sale');
  r = await post(buyer.client, `/events/${notYetId}/hold`,
    { __get: `/events/${notYetId}`, seats: ['ORCH-A-3'] });
  r = await buyer.client.follow(r);
  check('R5.4 holds refused before the sale opens', /not on sale yet/i.test(r.text));

  summary('holds');
  await pool.end();
})().catch((e) => { console.error(e); process.exit(1); });
