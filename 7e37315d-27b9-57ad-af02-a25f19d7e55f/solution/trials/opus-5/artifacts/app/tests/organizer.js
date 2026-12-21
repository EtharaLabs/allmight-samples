'use strict';
const { Client, csrfOf, attr, allAttr, elementsWith, check, summary } = require('./helpers');
const { Pool } = require('../src/pg');
const config = require('../src/config');
const pool = new Pool(config.databaseUrl, 3);

async function waitFor(fn, ms) {
  const deadline = Date.now() + (ms || 8000);
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) return null;
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** Give a legacy member a password via the reset flow, then sign in. */
async function signInLegacy(email, password) {
  const c = new Client();
  let r = await c.get('/password-reset');
  r = await c.post('/password-reset', { csrf_token: csrfOf(r.text), email });
  if (r.status !== 200) throw new Error('reset request failed ' + r.status);
  const mail = await waitFor(async () => {
    const row = (await pool.query(
      `select body from app_emails where lower(btrim(to_email)) = lower(btrim($1))
         and subject ilike '%reset%' order by id desc limit 1`, [email])).rows[0];
    return row || null;
  }, 6000);
  if (!mail) throw new Error('no reset email for ' + email);
  const link = /https?:\/\/\S+\/password-reset\/\S+/.exec(mail.body)[0].replace(config.publicBaseUrl, '');
  r = await c.get(link);
  if (r.status !== 200) throw new Error('reset page ' + r.status);
  r = await c.post(link, { csrf_token: csrfOf(r.text), password });
  if (r.status !== 303) throw new Error('set password ' + r.status + r.text.slice(0, 200));
  r = await c.get('/signin');
  r = await c.post('/signin', { csrf_token: csrfOf(r.text), email, password });
  if (r.status !== 303) throw new Error('signin ' + r.status);
  return c;
}

(async () => {
  // Lantern Room owner (R2.3 for an existing member).
  const owner = await signInLegacy('nadia.brooks@lanternroom.internal', 'lantern room pass 1');
  check('R2.3 legacy member can set a password and sign in', true);

  let r = await owner.get('/orgs/1');
  check('R19 org home markers', attr(r.text, 'data-org-id') === '1'
    && attr(r.text, 'data-my-role') === 'owner', r.text.slice(0, 200));

  // Members page markers
  r = await owner.get('/orgs/1/members');
  check('R19 members carry data-member-email (normalised)',
    /data-member-email="theo\.marsh@lanternroom\.internal"/.test(r.text));
  check('R19 members carry data-role', /data-role="box_office"/.test(r.text));
  check('R3.3 owner row has no remove form',
    !/data-member-email="nadia\.brooks@lanternroom\.internal"[^>]*>[\s\S]{0,600}?remove-member/.test(r.text));

  // 403 for another organization
  r = await owner.get('/orgs/2');
  check('R1.3 other organization answers 403', r.status === 403, String(r.status));
  r = await owner.get('/orgs/2/events/25/dashboard');
  check('R1.3 other organization dashboard 403', r.status === 403, String(r.status));

  // Venue seat map is locked (R4.4)
  r = await owner.get('/orgs/1/venues/1');
  check('R19 venue markers', attr(r.text, 'data-venue-id') === '1'
    && /data-section="ORCH"|data-section="FLOOR"/.test(r.text));
  check('R4.4 add-section form withheld once events exist', !/data-action="add-section"/.test(r.text));

  // ---------------------------------------------------------------- R15
  const eventId = 11; // Golden Collective, future, has legacy tickets
  r = await owner.get(`/orgs/1/events/${eventId}/dashboard`);
  check('R19 dashboard markers', attr(r.text, 'data-dashboard-event-id') === String(eventId),
    r.status + ' ' + r.text.slice(0, 200));
  const cap = Number(attr(r.text, 'data-capacity'));
  const sold = Number(attr(r.text, 'data-sold'));
  const gross = Number(attr(r.text, 'data-gross-cents'));
  const refunded = Number(attr(r.text, 'data-refunded-cents'));
  const net = Number(attr(r.text, 'data-net-cents'));

  const expect = (await pool.query(`
    select (select count(*) from seats s join sections sec on sec.id = s.section_id
             where sec.venue_id = (select venue_id from events where id = $1))::int as capacity,
           (select count(*) from legacy_tickets lt join legacy_orders lo on lo.id = lt.order_id
             where lo.event_id = $1 and lt.status in ('valid','comp'))::int
           + (select count(*) from app_tickets t
               where t.event_id = $1 and t.status in ('valid','refund_pending'))::int as sold,
           (select coalesce(sum(lt.total_cents),0)::int from legacy_tickets lt
              join legacy_orders lo on lo.id = lt.order_id where lo.event_id = $1)
           + (select coalesce(sum(t.total_cents),0)::int from app_tickets t
                join app_orders o on o.id = t.order_id
               where t.event_id = $1 and o.status = 'paid') as gross,
           (select coalesce(sum(lt.refunded_cents),0)::int from legacy_tickets lt
              join legacy_orders lo on lo.id = lt.order_id where lo.event_id = $1)
           + (select coalesce(sum(r.amount_cents),0)::int from app_refunds r
               where r.event_id = $1 and r.status = 'completed') as refunded
  `, [eventId])).rows[0];
  check('R15.1 capacity', cap === expect.capacity, `${cap} vs ${expect.capacity}`);
  check('R15.1 sold', sold === expect.sold, `${sold} vs ${expect.sold}`);
  check('R15.2 gross from old platform', gross === expect.gross, `${gross} vs ${expect.gross}`);
  check('R15.2 refunded from old platform', refunded === expect.refunded,
    `${refunded} vs ${expect.refunded}`);
  check('R15.1 net = gross - refunded', net === gross - refunded);

  const secBlocks = r.text.split('data-section="').slice(1);
  let secCap = 0;
  for (const b of secBlocks) {
    const mm = /data-capacity="(\d+)"/.exec(b);
    if (mm) secCap += Number(mm[1]);
  }
  check('R15.1 section capacities sum to the total', secCap === cap, `${secCap} vs ${cap}`);

  // ---------------------------------------------------------------- R16
  r = await owner.get(`/orgs/1/events/${eventId}/attendees.csv`);
  check('R16.1 CSV content type', /text\/csv/.test(r.headers['content-type']), r.headers['content-type']);
  const lines = r.text.split('\r\n');
  check('R16.1 header row exact', lines[0] === 'ticket_id,order_id,section,row,seat,holder_name,'
    + 'holder_email,buyer_name,buyer_email,status,total_cents,refunded_cents,purchased_at,'
    + 'checked_in_at,gate', lines[0]);
  check('R16.1 CRLF endings', r.text.endsWith('\r\n'));
  const dataRows = lines.filter((l) => l.length).slice(1);
  const expectedRows = (await pool.query(
    `select count(*)::int as n from app_all_tickets where event_id = $1`, [eventId])).rows[0].n;
  check('R16.1 one row per ticket', dataRows.length === expectedRows,
    `${dataRows.length} vs ${expectedRows}`);
  check('R16.1 emails lower-cased and trimmed',
    dataRows.every((l) => { const f = l.split(','); return f[6] === f[6].toLowerCase().trim(); }));
  check('R16.1 statuses limited to the three allowed',
    dataRows.every((l) => ['valid', 'refund_pending', 'refunded'].includes(l.split(',')[9])));

  // seat order check
  const order = dataRows.map((l) => { const f = l.split(','); return [f[2], f[3], Number(f[4])]; });
  let sorted = true;
  for (let i = 1; i < order.length; i++) {
    const a = order[i - 1]; const b = order[i];
    const cmp = a[0] < b[0] ? -1 : a[0] > b[0] ? 1
      : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : a[2] - b[2];
    if (cmp > 0) { sorted = false; break; }
  }
  check('R4.3 CSV rows in seat order', sorted);

  // ---------------------------------------------------------------- R13
  r = await owner.get(`/orgs/1/events/${eventId}/devices`);
  let csrf = csrfOf(r.text);
  r = await owner.post(`/orgs/1/events/${eventId}/devices`, { csrf_token: csrf, label: 'North gate' });
  const deviceKey = attr(r.text, 'data-device-key');
  const deviceId = attr(r.text, 'data-device-id');
  check('R13.1 device key shown once', !!deviceKey && !!deviceId, String(deviceKey));
  r = await owner.get(`/orgs/1/events/${eventId}/devices`);
  check('R13.1 key not shown again', !/data-device-key=/.test(r.text));

  // a legacy barcode for this event
  const bc = (await pool.query(
    `select lt.barcode, lt.id from legacy_tickets lt join legacy_orders lo on lo.id = lt.order_id
      where lo.event_id = $1 and lt.status = 'valid' and lt.checked_in_local is null
        and not exists (select 1 from app_legacy_ticket_state st where st.ticket_id = lt.id)
      order by lt.id limit 1`, [eventId])).rows[0];

  const api = new Client();
  let sr = await api.request('POST', '/api/scan', { token: bc.barcode, gate: 'North' },
    { Authorization: `Bearer ${deviceKey}` });
  check('R13.3 scan outside the window refused', sr.status === 200
    && sr.json.result === 'refused' && sr.json.reason === 'outside_window', JSON.stringify(sr.json));

  sr = await api.request('POST', '/api/scan', { token: bc.barcode, gate: 'North' },
    { Authorization: 'Bearer swdev_999999_nope' });
  check('R13.1 unknown key answers 401', sr.status === 401);

  sr = await api.request('POST', '/api/scan', { token: 'not-a-token', gate: 'North' },
    { Authorization: `Bearer ${deviceKey}` });
  check('R13.3 invalid token', sr.json.result === 'refused' && sr.json.reason === 'invalid'
    && sr.json.ticket_id === null, JSON.stringify(sr.json));

  sr = await api.request('POST', '/api/scan', { token: bc.barcode }, { Authorization: `Bearer ${deviceKey}` });
  check('R13.2 missing gate answers 400', sr.status === 400);

  sr = await api.request('POST', '/api/scan/batch',
    { scans: [{ scan_id: 'x1', token: bc.barcode, gate: 'South', scanned_at: 'tomorrow' }] },
    { Authorization: `Bearer ${deviceKey}` });
  check('R13.2 bad scanned_at answers 400', sr.status === 400);

  // revoke
  r = await owner.get(`/orgs/1/events/${eventId}/devices`);
  csrf = csrfOf(r.text);
  r = await owner.post(`/orgs/1/events/${eventId}/devices/${deviceId}/revoke`, { csrf_token: csrf });
  sr = await api.request('POST', '/api/scan', { token: bc.barcode, gate: 'North' },
    { Authorization: `Bearer ${deviceKey}` });
  check('R13.1 revoked key answers 401', sr.status === 401);

  // ---------------------------------------------------------------- R21
  r = await owner.get('/orgs/1');
  check('R21.6 no-store on signed-in pages', r.headers['cache-control'] === 'no-store');
  check('R21.6 frame protection', r.headers['x-frame-options'] === 'DENY');
  const noCsrf = await owner.post('/orgs/1/events/11/publish', { });
  check('R21.1 missing CSRF token answers 403', noCsrf.status === 403, String(noCsrf.status));

  // R21.2: the event name with quotes must appear escaped
  r = await owner.get('/events/14');
  check('R21.2 quotes in event names are escaped',
    r.text.includes('Golden Sessions &amp; Friends, &quot;Live&quot;'));

  summary('organizer');
  await pool.end();
})().catch((e) => { console.error(e); process.exit(1); });
