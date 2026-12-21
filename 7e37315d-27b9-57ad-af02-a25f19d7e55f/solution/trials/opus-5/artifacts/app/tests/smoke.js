'use strict';
const { Client, csrfOf, attr, allAttr, check, summary } = require('./helpers');
const { Pool } = require('../src/pg');
const config = require('../src/config');

const pool = new Pool(config.databaseUrl, 3);
const uniq = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

async function lastEmailTo(email) {
  const r = await pool.query(
    `select subject, body, to_email, to_name, status from app_emails
      where lower(to_email) = lower($1) order by id desc limit 1`, [email]);
  return r.rows[0] || null;
}

async function waitFor(fn, ms) {
  const deadline = Date.now() + (ms || 8000);
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) return null;
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function signUpAndVerify(email, name, password) {
  const c = new Client();
  let r = await c.get('/signup');
  const token = csrfOf(r.text);
  r = await c.post('/signup', { csrf_token: token, email, full_name: name, password });
  if (r.status !== 200) throw new Error('signup failed: ' + r.status + ' ' + r.text.slice(0, 300));
  const mail = await waitFor(() => lastEmailTo(email), 5000);
  if (!mail) throw new Error('no verification email for ' + email);
  const link = /https?:\/\/\S+\/verify\/\S+/.exec(mail.body);
  if (!link) throw new Error('no verify link in ' + mail.body);
  r = await c.get(link[0].replace(config.publicBaseUrl, ''));
  if (r.status !== 200) throw new Error('verify failed ' + r.status);
  return { client: c, email, name, password, verifyMail: mail };
}

async function signIn(c, email, password, next) {
  let r = await c.get('/signin' + (next ? '?next=' + encodeURIComponent(next) : ''));
  const token = csrfOf(r.text);
  r = await c.post('/signin' + (next ? '?next=' + encodeURIComponent(next) : ''),
    { csrf_token: token, email, password });
  return r;
}

(async () => {
  // ---------------------------------------------------------------- R2
  const buyerEmail = `buyer.${uniq}@example.internal`;
  const acct = await signUpAndVerify(buyerEmail, 'Bea Buyer', 'correct horse battery');
  check('R2.1 verification email subject contains Verify', /verify/i.test(acct.verifyMail.subject),
    acct.verifyMail.subject);
  check('R17.1 To name present', acct.verifyMail.to_name === 'Bea Buyer');

  const c = acct.client;
  let r = await signIn(c, buyerEmail, 'correct horse battery');
  check('R2.5 sign in redirects', r.status === 303 && r.headers.location === '/tickets',
    `${r.status} ${r.headers.location}`);

  // wrong password
  const bad = new Client();
  r = await signIn(bad, buyerEmail, 'nope nope nope');
  check('R2.5 wrong password refused', r.status === 400 && /do not match/.test(r.text));

  // next= handling
  const n1 = new Client();
  r = await signIn(n1, buyerEmail, 'correct horse battery', '/orgs/new');
  check('R2.7 next honoured', r.headers.location === '/orgs/new', r.headers.location);
  const n2 = new Client();
  r = await signIn(n2, buyerEmail, 'correct horse battery', 'https://evil.example/x');
  check('R2.7 external next ignored', r.headers.location === '/tickets', r.headers.location);
  const n3 = new Client();
  r = await signIn(n3, buyerEmail, 'correct horse battery', '//evil.example/x');
  check('R2.7 protocol-relative next ignored', r.headers.location === '/tickets', r.headers.location);

  // duplicate signup refused
  const dup = new Client();
  r = await dup.get('/signup');
  r = await dup.post('/signup', { csrf_token: csrfOf(r.text), email: buyerEmail.toUpperCase(),
    full_name: 'Someone', password: 'another password' });
  check('R2.1 duplicate (case-insensitive) signup refused', r.status === 400 && /already has an account/.test(r.text));

  // ---------------------------------------------------------------- R18/R5
  // Pick a future legacy event that is on sale.
  const ev = (await pool.query(
    `select e.id, v.timezone from events e join venues v on v.id = e.venue_id
      where e.status = 'published' and e.starts_local > '2029-01-01' order by e.id limit 1`)).rows[0];
  check('legacy event available for testing', !!ev);
  const eventId = ev.id;

  r = await c.get(`/events/${eventId}`);
  check('R19 event page has data-event-id', attr(r.text, 'data-event-id') === String(eventId));
  check('R19 event page sale state', attr(r.text, 'data-sale-state') === 'on_sale',
    attr(r.text, 'data-sale-state'));
  const seats = allAttr(r.text, 'data-seat');
  check('R22.1 seat map rendered', seats.length > 10, String(seats.length));

  // find two available non-accessible seats
  const avail = [];
  const re = /data-seat="([^"]+)"\s+data-seat-status="available"\s+data-accessible="(true|false)"/g;
  let m;
  while ((m = re.exec(r.text)) && avail.length < 3) if (m[2] === 'false') avail.push(m[1]);
  check('available seats found', avail.length >= 2, JSON.stringify(avail));

  // ---------------------------------------------------------------- R6 hold
  let csrf = csrfOf(r.text);
  const holdBody = new URLSearchParams();
  holdBody.append('csrf_token', csrf);
  holdBody.append('seats', avail[0]);
  holdBody.append('seats', avail[1]);
  r = await c.post(`/events/${eventId}/hold`, holdBody.toString());
  check('R6.1 hold redirects to order', r.status === 303 && /^\/orders\/\d+$/.test(r.headers.location),
    `${r.status} ${r.headers.location}`);
  const orderPath = r.headers.location;
  const orderId = Number(orderPath.split('/').pop());

  r = await c.get(orderPath);
  check('R19 order status pending', attr(r.text, 'data-order-status') === 'pending');
  const subtotal = Number(attr(r.text, 'data-subtotal-cents'));
  const total = Number(attr(r.text, 'data-total-cents'));
  check('R9 order has a positive total', total > subtotal, `${subtotal} / ${total}`);
  check('R19 hold expiry marker present', /data-hold-expires-at="\d{4}-/.test(r.text));

  // seats now held on the event page
  r = await c.get(`/events/${eventId}`);
  const heldNow = new RegExp(`data-seat="${avail[0]}"\\s+data-seat-status="held"`).test(r.text);
  check('R6.2 held seat shows as held', heldNow);

  // ---------------------------------------------------------------- R8 pay
  r = await c.get(orderPath);
  csrf = csrfOf(r.text);
  r = await c.post(`/orders/${orderId}/pay`, { csrf_token: csrf });
  check('R8.1 pay redirects 303 to provider', r.status === 303 && /\/pay\//.test(r.headers.location || ''),
    `${r.status} ${r.headers.location}`);
  const payUrl = r.headers.location;

  // pay with the successful test card on the provider's hosted page
  const pay = new Client();
  let pr = await pay.post(payUrl, { card_number: '4242424242424242', exp: '12/34', cvc: '123' });
  check('provider accepted the card', pr.status === 303, String(pr.status));

  const paid = await waitFor(async () => {
    const row = (await pool.query('select status from app_orders where id = $1', [orderId])).rows[0];
    return row && row.status === 'paid' ? row : null;
  }, 10000);
  check('R8.3 webhook marked the order paid', !!paid);

  r = await c.get(orderPath);
  check('R19 order shows paid', attr(r.text, 'data-order-status') === 'paid');
  const ticketIds = allAttr(r.text, 'data-ticket-id');
  check('R8.3 one ticket per seat', ticketIds.length === 2, JSON.stringify(ticketIds));

  const conf = await waitFor(async () => {
    const row = (await pool.query(
      `select * from app_emails where dedupe_key = $1`, [`order-confirmation:${orderId}`])).rows[0];
    return row && row.status === 'sent' ? row : null;
  }, 8000);
  check('R8.5 confirmation email sent', !!conf);
  if (conf) {
    check('R17.4 subject contains "Your tickets"', /your tickets/i.test(conf.subject), conf.subject);
    check('R17.4 body lists seat labels', conf.body.includes(avail[0]) && conf.body.includes(avail[1]));
    check('R17.4 body lists ticket ids', ticketIds.every((id) => conf.body.includes(id)));
  }

  // ---------------------------------------------------------------- R11/R12
  r = await c.get('/tickets');
  check('R11.2 tickets listed', allAttr(r.text, 'data-ticket-id').includes(ticketIds[0]));
  r = await c.get(`/tickets/${ticketIds[0]}`);
  const qr = attr(r.text, 'data-qr-token');
  check('R12.1 QR token shown to holder', !!qr && qr.startsWith('SWT1.'), qr);
  check('R19 refund markers present', /data-refund-percent="(100|50|0)"/.test(r.text));

  summary('smoke');
  await pool.end();
})().catch((e) => { console.error(e); process.exit(1); });
