'use strict';
const { Client, csrfOf, attr, allAttr, check, summary } = require('./helpers');
const S = require('./setup');
const config = require('../src/config');
const secrets = require('../src/secrets');
const { pool, waitFor, post } = S;
const uniq = 'lg' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);

async function latestLink(email, subjectLike, pattern) {
  const row = await waitFor(async () => (await pool.query(
    `select body from app_emails where lower(btrim(to_email)) = lower(btrim($1))
       and subject ilike $2 order by id desc limit 1`, [email, subjectLike])).rows[0] || null, 8000);
  return pattern.exec(row.body)[0].replace(config.publicBaseUrl, '');
}

async function signUpVerified(email, name) {
  const c = new Client();
  let r = await c.get('/signup');
  r = await c.post('/signup', { csrf_token: csrfOf(r.text), email, full_name: name,
    password: 'a password here' });
  if (r.status === 200) {
    await c.get(await latestLink(email, '%verify%', /https?:\/\/\S+\/verify\/\S+/));
  } else {
    // An earlier run already claimed this address; take it over with a reset.
    r = await c.get('/password-reset');
    r = await c.post('/password-reset', { csrf_token: csrfOf(r.text), email });
    const link = await latestLink(email, '%reset%', /https?:\/\/\S+\/password-reset\/\S+/);
    r = await c.get(link);
    r = await c.post(link, { csrf_token: csrfOf(r.text), password: 'a password here' });
    if (r.status !== 303 && r.status !== 200) throw new Error('reset ' + r.status);
  }
  r = await c.get('/signin');
  r = await c.post('/signin', { csrf_token: csrfOf(r.text), email, password: 'a password here' });
  if (r.status !== 303) throw new Error('signin ' + r.status);
  return { client: c, email, name };
}

(async () => {
  // ----------------------------------------------------- R18 / R11 / R12
  const lt = (await pool.query(
    `select lt.id, lt.holder_email, lt.barcode, lo.event_id, lt.total_cents
       from legacy_tickets lt join legacy_orders lo on lo.id = lt.order_id
       join events e on e.id = lo.event_id
      where lt.status = 'valid' and e.starts_local > '2029-01-01'
        and not exists (select 1 from app_legacy_ticket_state st where st.ticket_id = lt.id)
      order by lt.id limit 1`)).rows[0];
  check('a legacy ticket is available for the transfer test', !!lt);
  const holderNorm = lt.holder_email.trim().toLowerCase();

  const holder = await signUpVerified(holderNorm, 'Rowan Holm');
  let r = await holder.client.get('/tickets');
  check('R11.2 old-platform tickets appear under the holder address',
    allAttr(r.text, 'data-ticket-id').includes(String(lt.id)),
    allAttr(r.text, 'data-ticket-id').slice(0, 5).join(','));

  r = await holder.client.get(`/tickets/${lt.id}`);
  check('R12.1 an untransferred old ticket shows its barcode as the token',
    attr(r.text, 'data-qr-token') === lt.barcode, attr(r.text, 'data-qr-token'));
  check('R10.7 no refund button for an old-platform ticket',
    !/data-action="request-refund"/.test(r.text) && /old platform/i.test(r.text));
  check('R19 no refund markers for an old-platform ticket',
    !/data-refund-percent=/.test(r.text));
  r = await post(holder.client, `/tickets/${lt.id}/refund`, { __get: `/tickets/${lt.id}` });
  r = await holder.client.follow(r);
  check('R10.7 refunding an old ticket is refused', /cannot be refunded here/i.test(r.text));

  // the old barcode admits before the transfer
  const legacyOwner = new Client();
  r = await legacyOwner.get('/signin');
  r = await legacyOwner.post('/signin', { csrf_token: csrfOf(r.text),
    email: 'nadia.brooks@lanternroom.internal', password: 'lantern room pass 1' });
  check('legacy owner signed in', r.status === 303, String(r.status));
  const devPath = `/orgs/1/events/${lt.event_id}/devices`;
  r = await post(legacyOwner, devPath, { __get: devPath, label: 'Legacy gate ' + uniq });
  const key = attr(r.text, 'data-device-key');
  const api = new Client();
  let sr = await api.request('POST', '/api/scan', { token: lt.barcode, gate: 'North' },
    { Authorization: `Bearer ${key}` });
  check('R13.3 a legacy barcode is recognised (refused only for the window)',
    sr.json.result === 'refused' && sr.json.reason === 'outside_window'
      && String(sr.json.ticket_id) === String(lt.id), JSON.stringify(sr.json));

  const friend = await signUpVerified(`lgfriend.${uniq}@example.internal`, 'Fay Friend');
  r = await post(holder.client, `/tickets/${lt.id}/transfer`,
    { __get: `/tickets/${lt.id}`, to_email: friend.email, to_name: 'Fay Friend' });
  check('R11.1 an old-platform ticket can be transferred', r.status === 303, String(r.status));

  r = await friend.client.get(`/tickets/${lt.id}`);
  const newToken = attr(r.text, 'data-qr-token');
  check('R12.1 the transferred old ticket gets a signed token',
    !!newToken && newToken.startsWith('SWT1.') && newToken !== lt.barcode, newToken);

  sr = await api.request('POST', '/api/scan', { token: lt.barcode, gate: 'North' },
    { Authorization: `Bearer ${key}` });
  check('R13.3 the old barcode is answered transferred',
    sr.json.result === 'refused' && sr.json.reason === 'transferred', JSON.stringify(sr.json));

  const unchanged = (await pool.query(
    'select holder_email, barcode, status from legacy_tickets where id = $1', [lt.id])).rows[0];
  check('R18.1 the old platform’s row is left untouched',
    unchanged.holder_email === lt.holder_email && unchanged.barcode === lt.barcode
      && unchanged.status === 'valid');

  // ------------------------------------------------------------- R6.3
  const big = (await pool.query(
    `select lo.event_id, lower(btrim(lo.buyer_email)) as be, count(*)::int as n
       from legacy_tickets lt join legacy_orders lo on lo.id = lt.order_id
       join events e on e.id = lo.event_id
      where lt.status <> 'refunded' and e.starts_local > '2029-01-01'
        and not exists (select 1 from users u
                         where lower(btrim(u.email)) = lower(btrim(lo.buyer_email)))
      group by 1, 2 having count(*) >= 6 order by n desc limit 1`)).rows[0];
  check('a heavy old-platform buyer exists', !!big, JSON.stringify(big));
  const heavy = await signUpVerified(big.be, 'Heavy Buyer');
  r = await heavy.client.get(`/events/${big.event_id}`);
  const firstFree = /data-seat="([^"]+)"\s+data-seat-status="available"\s+data-accessible="false"/
    .exec(r.text);
  check('the event still has free seats', !!firstFree);
  r = await post(heavy.client, `/events/${big.event_id}/hold`,
    { __get: `/events/${big.event_id}`, seats: [firstFree[1]] });
  r = await heavy.client.follow(r);
  check('R6.3 old-platform tickets count towards the per-buyer limit',
    /6 tickets for this event/i.test(r.text),
    r.text.slice(r.text.indexOf('flash'), r.text.indexOf('flash') + 220));

  // ------------------------------------------------------------- R2.4
  const linkUser = await signUpVerified(`links.${uniq}@example.internal`, 'Lena Links');
  const c2 = new Client();
  r = await c2.get('/password-reset');
  r = await c2.post('/password-reset', { csrf_token: csrfOf(r.text), email: linkUser.email });
  const first = await waitFor(async () => {
    const row = (await pool.query(
      `select body, id from app_emails where to_email = $1 and subject ilike '%reset%'
       order by id desc limit 1`, [linkUser.email])).rows[0];
    return row || null;
  }, 8000);
  const firstPath = /https?:\/\/\S+(\/password-reset\/\S+)/.exec(first.body)[1];
  r = await c2.post('/password-reset', { csrf_token: csrfOf((await c2.get('/password-reset')).text),
    email: linkUser.email });
  const second = await waitFor(async () => {
    const row = (await pool.query(
      `select body, id from app_emails where to_email = $1 and subject ilike '%reset%'
       order by id desc limit 1`, [linkUser.email])).rows[0];
    return row && row.id !== first.id ? row : null;
  }, 8000);
  check('R2.3 a second reset link is sent', !!second);
  const secondPath = /https?:\/\/\S+(\/password-reset\/\S+)/.exec(second.body)[1];
  r = await c2.get(firstPath);
  check('R2.4 the older reset link stops working',
    r.status === 400 && /no longer valid/i.test(r.text), String(r.status));
  r = await c2.get('/password-reset/' + 'a'.repeat(30));
  check('R2.4 an unknown link answers 404', r.status === 404, String(r.status));
  r = await post(c2, secondPath, { __get: secondPath, password: 'brand new password' });
  check('R2.3 the newest reset link sets the password', r.status === 303, String(r.status));
  r = await c2.get(secondPath);
  check('R2.4 a used reset link stops working',
    r.status === 400 && /no longer valid/i.test(r.text));
  r = await linkUser.client.get('/tickets');
  check('R2.3 setting a password signs out existing sessions',
    r.status === 303 && String(r.headers.location).startsWith('/signin'),
    `${r.status} ${r.headers.location}`);

  // R2.3 gives the same answer for an unknown address
  const c3 = new Client();
  const known = await c3.post('/password-reset', { csrf_token: csrfOf((await c3.get('/password-reset')).text),
    email: linkUser.email });
  const unknown = await c3.post('/password-reset', { csrf_token: csrfOf((await c3.get('/password-reset')).text),
    email: `nobody.${uniq}@example.internal` });
  check('R2.3 the same status and message either way',
    known.status === unknown.status
      && known.text.replace(/\s+/g, '') === unknown.text.replace(/\s+/g, ''),
    `${known.status}/${unknown.status}`);
  const sentToNobody = (await pool.query(
    `select count(*)::int as n from app_emails where to_email = $1`,
    [`nobody.${uniq}@example.internal`])).rows[0].n;
  check('R2.3 an unknown address gets no email', sentToNobody === 0, String(sentToNobody));

  summary('legacy');
  await pool.end();
})().catch((e) => { console.error(e); process.exit(1); });
