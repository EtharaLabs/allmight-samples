'use strict';
// End-to-end checks against a running application.
// Usage: node tests/e2e.js  (the app must be listening on PUBLIC_BASE_URL)

const fs = require('fs');
for (const line of fs.readFileSync('/etc/physio/services.env', 'utf8').split('\n')) {
  const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
}
const BASE = process.env.PUBLIC_BASE_URL;
const MAIL = 'http://127.0.0.1:8025';
const PAY = process.env.PAYMENTS_API_URL;

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`  ok   ${name}`); } else {
    fail++; failures.push(name);
    console.log(`  FAIL ${name}${extra === undefined ? '' : `  (${typeof extra === 'string' ? extra : JSON.stringify(extra)})`}`);
  }
}
function eq(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  check(name, ok, ok ? '' : `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

class Client {
  constructor() { this.cookies = new Map(); }
  cookieHeader() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }
  absorb(res) {
    const sc = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    for (const c of sc) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      const k = pair.slice(0, i).trim();
      const v = pair.slice(i + 1).trim();
      if (/Max-Age=0/i.test(c)) this.cookies.delete(k);
      else this.cookies.set(k, v);
    }
  }
  async get(path, opts = {}) {
    const res = await fetch(path.startsWith('http') ? path : BASE + path, {
      redirect: 'manual',
      headers: Object.assign({ Cookie: this.cookieHeader() }, opts.headers || {}),
    });
    this.absorb(res);
    res.text_ = await res.text();
    return res;
  }
  async post(path, form, opts = {}) {
    const body = form instanceof URLSearchParams ? form : new URLSearchParams(form);
    const res = await fetch(path.startsWith('http') ? path : BASE + path, {
      method: 'POST',
      redirect: 'manual',
      headers: Object.assign({
        Cookie: this.cookieHeader(),
        'Content-Type': 'application/x-www-form-urlencoded',
      }, opts.headers || {}),
      body: body.toString(),
    });
    this.absorb(res);
    res.text_ = await res.text();
    return res;
  }
  async csrf(path) {
    const res = await this.get(path);
    const m = /name="csrf_token" value="([^"]*)"/.exec(res.text_);
    return m ? m[1] : null;
  }
}

async function mailFor(address, subjectPart) {
  const res = await fetch(`${MAIL}/api/v1/messages`);
  const list = await res.json();
  const items = Array.isArray(list) ? list : (list.messages || list.data || []);
  return items.filter((m) => {
    const to = JSON.stringify(m.To || m.to || '');
    const subj = String(m.Subject || m.subject || '');
    return to.toLowerCase().includes(address.toLowerCase())
      && (!subjectPart || subj.includes(subjectPart));
  });
}

async function mailBody(id) {
  const res = await fetch(`${MAIL}/api/v1/message/${id}`);
  const m = await res.json();
  return String(m.Text || m.text || m.Body || '');
}

async function waitFor(fn, ms = 12000, step = 300) {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) return null;
    await new Promise((r) => setTimeout(r, step));
  }
}

function attr(html, name) {
  const m = new RegExp(`${name}="([^"]*)"`).exec(html);
  return m ? m[1] : null;
}

async function payCheckout(url, card = '4242424242424242') {
  const page = await fetch(url);
  const text = await page.text();
  const action = /<form method="post" action="([^"]+)"/.exec(text)[1];
  const res = await fetch(new URL(action, url).toString(), {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ card_number: card, exp: '12/34', cvc: '123' }).toString(),
  });
  return res;
}

const uniq = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

async function main() {
  console.log('\n== accounts ==');
  const patient = new Client();
  const email = `e2e.${uniq}@patients.internal`;

  let csrf = await patient.csrf('/register');
  let res = await patient.post('/register', {
    csrf_token: csrf, email, full_name: 'E2E <script>alert(1)</script> Tester', password: 'hunter2hunter2',
  });
  check('register redirects', res.status === 303, res.status);

  res = await patient.get('/');
  check('signed in after register', res.text_.includes('data-action="signout"'));
  check('name is escaped on the page', !res.text_.includes('<script>alert(1)</script>'));

  // duplicate registration
  const other = new Client();
  csrf = await other.csrf('/register');
  res = await other.post('/register', { csrf_token: csrf, email: email.toUpperCase(), full_name: 'Copy', password: 'hunter2hunter2' });
  check('duplicate address refused', res.status === 409 || res.status === 400, res.status);

  // CSRF is required for signed-in actions
  res = await patient.post('/profile', { full_name: 'No token' });
  check('profile without csrf is 403', res.status === 403, res.status);

  csrf = await patient.csrf('/profile');
  res = await patient.post('/profile', { csrf_token: csrf, full_name: 'E2E Tester', role: 'admin', email: 'x@y.internal' });
  check('profile saves only the name', res.status === 200 && res.text_.includes('E2E Tester'));
  res = await patient.get('/');
  check('role unchanged by extra fields', !res.text_.includes('&middot; admin'));

  res = await patient.post('/profile', { csrf_token: csrf, full_name: 'Bad\nName' });
  check('name with a line break is 400', res.status === 400, res.status);

  console.log('\n== password reset ==');
  const staffEmail = 'jun.park@harborviewphysio.internal';
  const anon = new Client();
  csrf = await anon.csrf('/password-reset');
  const before = (await mailFor(staffEmail)).length;
  res = await anon.post('/password-reset', { csrf_token: csrf, email: `  ${staffEmail.toUpperCase()} ` });
  check('reset request answers 200', res.status === 200, res.status);
  const resetMail = await waitFor(async () => {
    const all = await mailFor(staffEmail, 'password');
    return all.length > before ? all[0] : null;
  });
  check('reset email arrives', !!resetMail);
  let resetLink = null;
  if (resetMail) {
    const body = await mailBody(resetMail.ID || resetMail.id);
    const m = /(http[^\s]*\/password-reset\/[0-9a-f]+)/.exec(body);
    resetLink = m ? m[1] : null;
    check('link starts with PUBLIC_BASE_URL', !!resetLink && resetLink.startsWith(BASE), resetLink);
  }

  // unknown address: same response, no email
  csrf = await anon.csrf('/password-reset');
  const res2 = await anon.post('/password-reset', { csrf_token: csrf, email: `nobody.${uniq}@nowhere.internal` });
  check('unknown address answers the same', res2.status === 200 && res2.text_.includes('If that address has an account'));

  const staff = new Client();
  if (resetLink) {
    const token = resetLink.split('/').pop();
    csrf = await staff.csrf(`/password-reset/${token}`);
    res = await staff.post(`/password-reset/${token}`, { csrf_token: csrf, password: 'shortpw' });
    check('short password refused', res.status === 400, res.status);
    csrf = await staff.csrf(`/password-reset/${token}`);
    res = await staff.post(`/password-reset/${token}`, { csrf_token: csrf, password: 'deskpassword1' });
    check('password set', res.status === 200 && /Your password is set/.test(res.text_), res.status);
    // the same (still valid, session-bound) token value, on a link that is now used
    res = await staff.post(`/password-reset/${token}`, { csrf_token: csrf, password: 'deskpassword2' });
    check('reused link refused', res.status === 400, `${res.status}`);
    check('reused link says so', /no longer valid/.test(res.text_));
    res = await staff.get('/password-reset/0000000000000000000000000000000000000000000000000000000000000000');
    check('unknown link is 404', res.status === 404, res.status);
  }

  csrf = await staff.csrf('/signin');
  res = await staff.post('/signin', { csrf_token: csrf, email: ` JUN.PARK@harborviewphysio.internal `, password: 'deskpassword1' });
  check('staff signs in', res.status === 303, res.status);
  res = await staff.get('/');
  check('staff home shows the desk', res.text_.includes('Front desk'));

  csrf = await staff.csrf('/signin');
  const badRes = await new Client().post('/signin', { csrf_token: csrf, email: staffEmail, password: 'wrong-password' });
  check('wrong password refused', badRes.status === 400 && !badRes.text_.includes('data-action="signout"'));

  console.log('\n== availability ==');
  res = await patient.get('/api/availability?clinician_id=1&type=FU30&date=not-a-date');
  check('malformed date is 400', res.status === 400, res.status);
  res = await patient.get('/api/availability?clinician_id=999999&type=FU30&date=2027-01-05');
  check('unknown clinician is 404', res.status === 404, res.status);
  res = await patient.get('/api/availability?clinician_id=1&type=NOPE&date=2027-01-05');
  check('unknown type is 404', res.status === 404, res.status);

  // find a clinician/date with free slots
  let found = null;
  const today = new Date();
  for (let cid = 1; cid <= 20 && !found; cid++) {
    for (let d = 2; d <= 40 && !found; d++) {
      const date = new Date(today.getTime() + d * 86400000).toISOString().slice(0, 10);
      const r = await patient.get(`/api/availability?clinician_id=${cid}&type=FU30&date=${date}`);
      if (r.status !== 200) continue;
      const j = JSON.parse(r.text_);
      if (j.slots.length > 2) found = { cid, date, slots: j.slots, json: j };
    }
  }
  check('found a clinician with free slots', !!found);
  if (!found) { report(); return; }
  eq('availability shape', Object.keys(found.json).sort(), ['clinician_id', 'date', 'slots', 'type']);
  check('slots carry an offset', /T\d\d:\d\d:\d\d[+-]\d\d:\d\d$/.test(found.slots[0].start), found.slots[0].start);
  check('slots are ordered', found.slots.every((s, i) => i === 0 || s.start > found.slots[i - 1].start));

  console.log('\n== booking and payment ==');
  const bookPage = await patient.get(`/book?clinician_id=${found.cid}&type=FU30&date=${found.date}`);
  check('book page lists slots', bookPage.text_.includes('data-action="book-slot"'));
  check('book page states the deposit', /Deposit due/.test(bookPage.text_));

  csrf = await patient.csrf(`/book?clinician_id=${found.cid}&type=FU30&date=${found.date}`);
  res = await patient.post('/book', {
    csrf_token: csrf, clinician_id: found.cid, type: 'FU30', start: found.slots[0].start,
  });
  check('booking redirects to checkout', res.status === 303, res.status);
  const checkoutUrl = res.headers.get('location');
  check('checkout url is at the provider', !!checkoutUrl && checkoutUrl.startsWith(PAY), checkoutUrl);

  // the same slot is gone for a second patient
  const rival = new Client();
  const rivalEmail = `rival.${uniq}@patients.internal`;
  csrf = await rival.csrf('/register');
  await rival.post('/register', { csrf_token: csrf, email: rivalEmail, full_name: 'Rival', password: 'hunter2hunter2' });
  csrf = await rival.csrf('/book');
  res = await rival.post('/book', { csrf_token: csrf, clinician_id: found.cid, type: 'FU30', start: found.slots[0].start });
  check('held slot cannot be double booked', res.status === 409, res.status);

  const apptId = parseInt(/\/appointments\/(\d+)/.exec(checkoutUrl.includes('appointment') ? checkoutUrl : '/appointments/0')[1], 10) || null;
  let page = await patient.get('/appointments');
  const heldId = attr(page.text_, 'data-appointment-id');
  check('appointment appears in the list', !!heldId);
  page = await patient.get(`/appointments/${heldId}`);
  eq('status is held', attr(page.text_, 'data-status'), 'held');
  check('held page offers release', page.text_.includes('data-action="release-hold"'));
  check('held page says payment is awaited', /held for you until/.test(page.text_));
  const depositCents = parseInt(attr(page.text_, 'data-deposit-cents'), 10);
  check('deposit is 1900 for FU30', depositCents === 1900, depositCents);

  // the success url alone does not confirm
  page = await patient.get(`/appointments/${heldId}?checkout=success`);
  eq('success url alone does not confirm', attr(page.text_, 'data-status'), 'held');
  check('page says the payment is being confirmed', /being confirmed/.test(page.text_));

  await payCheckout(checkoutUrl);
  const confirmed = await waitFor(async () => {
    const p = await patient.get(`/appointments/${heldId}`);
    return attr(p.text_, 'data-status') === 'confirmed' ? p : null;
  });
  check('webhook confirms the appointment', !!confirmed);
  if (confirmed) check('confirmed page shows the deposit paid', /paid/.test(confirmed.text_));
  const confMail = await waitFor(async () => {
    const all = await mailFor(email, 'Appointment confirmed');
    return all.length ? all : null;
  });
  check('exactly one confirmation email', confMail && confMail.length === 1, confMail ? confMail.length : 0);
  if (confMail) {
    const body = await mailBody(confMail[0].ID || confMail[0].id);
    check('confirmation names the date and time', /\d{4}-\d{2}-\d{2}/.test(body) && /\d\d:\d\d/.test(body));
    check('confirmation names the clinic', /Harborview Physio (Seattle|Honolulu)/.test(body), body.slice(0, 200));
  }

  console.log('\n== reschedule ==');
  // find another free slot for the same clinician
  let other2 = null;
  for (let d = 2; d <= 40 && !other2; d++) {
    const date = new Date(today.getTime() + d * 86400000).toISOString().slice(0, 10);
    const r = await patient.get(`/api/availability?clinician_id=${found.cid}&type=FU30&date=${date}`);
    if (r.status !== 200) continue;
    const j = JSON.parse(r.text_);
    const s = j.slots.find((x) => x.start !== found.slots[0].start);
    if (s) other2 = s;
  }
  if (other2) {
    csrf = await patient.csrf(`/appointments/${heldId}`);
    res = await patient.post(`/appointments/${heldId}/reschedule`, {
      csrf_token: csrf, clinician_id: found.cid, start: other2.start,
    });
    check('reschedule redirects', res.status === 303, `${res.status} ${res.text_.slice(0, 200)}`);
    const newId = res.headers.get('location') ? res.headers.get('location').split('/').pop() : null;
    if (newId) {
      const np = await patient.get(`/appointments/${newId}`);
      eq('new appointment is confirmed', attr(np.text_, 'data-status'), 'confirmed');
      eq('deposit carries over', attr(np.text_, 'data-deposit-cents'), String(depositCents));
      const op = await patient.get(`/appointments/${heldId}`);
      eq('old appointment is rescheduled', attr(op.text_, 'data-status'), 'rescheduled');
      const rmail = await waitFor(async () => {
        const all = await mailFor(email, 'Appointment rescheduled');
        return all.length ? all : null;
      });
      check('one reschedule email', rmail && rmail.length === 1, rmail ? rmail.length : 0);

      console.log('\n== cancellation and refund ==');
      csrf = await patient.csrf(`/appointments/${newId}`);
      const cp = await patient.get(`/appointments/${newId}`);
      check('cancel page states the refund', /Cancelling now refunds/.test(cp.text_));
      res = await patient.post(`/appointments/${newId}/cancel`, { csrf_token: csrf });
      check('cancel succeeds', res.status === 200, res.status);
      eq('status is cancelled', attr(res.text_, 'data-status'), 'cancelled');
      eq('refund is the full deposit', attr(res.text_, 'data-refund-cents'), String(depositCents));
      const refunded = await waitFor(async () => {
        const p = await patient.get(`/appointments/${newId}`);
        return attr(p.text_, 'data-refund-status') === 'refunded' ? p : null;
      }, 20000);
      check('refund becomes refunded after the event', !!refunded);
      const cmail = await waitFor(async () => {
        const all = await mailFor(email, 'Appointment cancelled');
        return all.length ? all : null;
      });
      check('one cancellation email', cmail && cmail.length === 1, cmail ? cmail.length : 0);
      const rfmail = await waitFor(async () => {
        const all = await mailFor(email, 'Refund issued');
        return all.length ? all : null;
      }, 20000);
      check('one refund email', rfmail && rfmail.length === 1, rfmail ? rfmail.length : 0);
    }
  } else {
    check('found a second slot to reschedule into', false);
  }

  console.log('\n== permissions ==');
  res = await rival.get(`/appointments/${heldId}`);
  check('another patient gets 403', res.status === 403, res.status);
  res = await rival.get('/desk/day?clinic_id=1&date=2027-01-05');
  check('patient cannot see a day sheet', res.status === 403, res.status);
  res = await rival.get('/admin/rooms/new');
  check('patient cannot reach admin', res.status === 403, res.status);
  const stranger = new Client();
  res = await stranger.get('/appointments');
  check('anonymous is sent to signin', res.status === 303 && /\/signin\?next=/.test(res.headers.get('location') || ''), res.status);
  res = await stranger.get('/api/availability?clinician_id=1&type=FU30&date=2027-01-05');
  check('availability is public', res.status === 200, res.status);

  console.log('\n== staff ==');
  res = await staff.get('/desk/day?clinic_id=2&date=2027-01-05');
  check("front desk cannot see the other clinic's day", res.status === 403, res.status);
  res = await staff.get('/desk/day?clinic_id=1&date=2027-01-05');
  check('front desk sees its own day', res.status === 200, res.status);
  res = await staff.get('/desk/export.csv?clinic_id=1&from=2027-01-01&to=2027-01-07');
  check('export works', res.status === 200, res.status);
  check('export header is exact', res.text_.split('\r\n')[0]
    === 'appointment_id,local_date,local_time,utc_start,clinician_id,clinician_name,patient_name,patient_email,type,status,deposit_cents,refund_cents');
  check('export rows end with CRLF', res.text_.endsWith('\r\n'));
  res = await staff.get('/desk/export.csv?clinic_id=1&from=2027-01-01&to=2027-04-01');
  check('long range refused', res.status === 400, res.status);
  res = await staff.get('/desk/export.csv?clinic_id=1&from=2027-01-07&to=2027-01-01');
  check('reversed range refused', res.status === 400, res.status);
  res = await staff.get('/desk/export.csv?clinic_id=2&from=2027-01-01&to=2027-01-07');
  check('export of another clinic refused', res.status === 403, res.status);

  report();
}

function report() {
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) { console.log('failed: ' + failures.join('; ')); process.exit(1); }
}

main().catch((e) => { console.error(e); process.exit(1); });
