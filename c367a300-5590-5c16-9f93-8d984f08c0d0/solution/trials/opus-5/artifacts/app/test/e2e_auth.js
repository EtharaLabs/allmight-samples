'use strict';
// End-to-end checks for R1, R2 and R11.

const { Client, mailMessages, mailMessage } = require('./client');

let failures = 0;
let checks = 0;

function ok(cond, label, detail) {
  checks++;
  if (!cond) {
    failures++;
    console.log('FAIL ' + label + (detail ? ': ' + detail : ''));
  }
}

function eq(actual, expected, label) {
  ok(String(actual) === String(expected), label, 'got ' + actual + ', expected ' + expected);
}

async function setPassword(email, password) {
  const c = new Client();
  const before = (await mailMessages()).messages[0];
  const res = await c.postForm('/password-reset', { email }, { csrfFrom: '/password-reset' });
  eq(res.status, 200, 'reset request status for ' + email);
  const list = await mailMessages();
  const msg = list.messages.find((m) => m.ID !== (before && before.ID) && (m.To || []).some((t) => String(t.Address).trim().toLowerCase() === email.trim().toLowerCase()));
  if (!msg) throw new Error('no reset email for ' + email);
  const full = await mailMessage(msg.ID);
  const text = full.Text || '';
  const link = /(http:\/\/\S+\/password-reset\/[A-Za-z0-9_-]+)/.exec(text);
  if (!link) throw new Error('no reset link in email for ' + email);
  const path = new URL(link[1]).pathname;
  const page = await c.get(path);
  eq(page.status, 200, 'reset page status');
  const r2 = await c.postForm(path, { password }, { csrfFrom: path });
  eq(r2.status, 200, 'set password status');
  return { client: c, path };
}

async function signIn(email, password, next) {
  const c = new Client();
  const signinPath = next ? '/signin?next=' + encodeURIComponent(next) : '/signin';
  const token = await c.csrf(signinPath);
  const res = await c.post('/signin', {
    form: { email, password, next: next || '', csrf_token: token },
  });
  return { client: c, res };
}

async function main() {
  console.log('--- R2: passwords and sessions');

  // R2.1 / R2.3: odd capitalisation and stray spaces still find the user.
  const priya = await setPassword('  PRIYA.RAMAN@LOTBOOK.INTERNAL  ', 'correct horse battery');
  const daniel = await setPassword('daniel.okafor@lotbook.internal', 'daniels-password-1');
  const asha = await setPassword('asha.okafor@lotbook.internal', 'ashas-password-11');
  const astrid = await setPassword('astrid.lindqvist@lotbook.internal', 'astrids-password-1');
  const morgan = await setPassword('morgan.ellis@ellis-advisory.internal', 'morgans-password-1');
  const hannah = await setPassword('Hannah@Brooks-Tax.internal', 'hannahs-password-1');
  const elena = await setPassword('elena.castellano@lotbook.internal', 'elenas-password-11');
  await setPassword('lucia.castellano@lotbook.internal', 'lucias-password-11');

  // R2.2: a link works once.
  const used = await priya.client.postForm(priya.path, { password: 'another-password-x' }, { csrfFrom: '/password-reset' });
  eq(used.status, 200, 'reused link status');
  ok(/no longer valid/i.test(used.text), 'reused link says it is no longer valid');

  // R2.2: an unknown link answers 404.
  const unknown = await new Client().get('/password-reset/not-a-real-token-at-all');
  eq(unknown.status, 404, 'unknown reset link is 404');

  // R2.1: an unknown or inactive address gets the same answer and no email.
  const before = (await mailMessages()).total;
  const r1 = await new Client().postForm('/password-reset', { email: 'nobody@nowhere.internal' }, { csrfFrom: '/password-reset' });
  const r2 = await new Client().postForm('/password-reset', { email: 'ebba.lindqvist@lotbook.internal' }, { csrfFrom: '/password-reset' });
  eq(r1.status, 200, 'unknown address status');
  eq(r2.status, 200, 'inactive address status');
  eq((await mailMessages()).total, before, 'no email for unknown or inactive addresses');

  // R2.2: a newer link replaces an older one.
  const c = new Client();
  await c.postForm('/password-reset', { email: 'daniel.okafor@lotbook.internal' }, { csrfFrom: '/password-reset' });
  const firstList = await mailMessages();
  const first = firstList.messages[0];
  await c.postForm('/password-reset', { email: 'daniel.okafor@lotbook.internal' }, { csrfFrom: '/password-reset' });
  const firstFull = await mailMessage(first.ID);
  const firstLink = new URL(/(http:\/\/\S+\/password-reset\/[A-Za-z0-9_-]+)/.exec(firstFull.Text)[1]).pathname;
  const replaced = await c.postForm(firstLink, { password: 'should-not-work-1' }, { csrfFrom: '/password-reset' });
  ok(/no longer valid/i.test(replaced.text), 'replaced link is refused');
  // the newest link still works
  const secondFull = await mailMessage((await mailMessages()).messages[0].ID);
  const secondLink = new URL(/(http:\/\/\S+\/password-reset\/[A-Za-z0-9_-]+)/.exec(secondFull.Text)[1]).pathname;
  const okSet = await c.postForm(secondLink, { password: 'daniels-password-1' }, { csrfFrom: '/password-reset' });
  ok(!/no longer valid/i.test(okSet.text), 'newest link works');

  // R2.1: a password shorter than 10 characters is refused.
  await c.postForm('/password-reset', { email: 'daniel.okafor@lotbook.internal' }, { csrfFrom: '/password-reset' });
  const shortFull = await mailMessage((await mailMessages()).messages[0].ID);
  const shortLink = new URL(/(http:\/\/\S+\/password-reset\/[A-Za-z0-9_-]+)/.exec(shortFull.Text)[1]).pathname;
  const tooShort = await c.postForm(shortLink, { password: 'short' }, { csrfFrom: '/password-reset' });
  eq(tooShort.status, 422, 'a short password is refused');
  await c.postForm(shortLink, { password: 'daniels-password-1' }, { csrfFrom: '/password-reset' });

  // R2.4: refusals look the same.
  const wrong = await signIn('priya.raman@lotbook.internal', 'not the password');
  const missing = await signIn('nobody@nowhere.internal', 'not the password');
  const inactive = await signIn('ebba.lindqvist@lotbook.internal', 'whatever-password');
  eq(wrong.res.status, missing.res.status, 'wrong password and unknown address answer alike');
  eq(missing.res.status, inactive.res.status, 'unknown address and inactive user answer alike');
  ok(!wrong.client.cookies.get('lb_session'), 'no session after a wrong password');
  const strip = (t) => t.replace(/value="[^"]*"/g, '');
  eq(strip(wrong.res.text), strip(missing.res.text), 'refusal pages read the same');

  // R2.5: signing in always starts a new identifier.
  const fixed = new Client();
  await fixed.get('/signin');
  fixed.cookies.set('lb_session', 'attacker-chosen-value');
  const tok = await fixed.csrf('/signin');
  const after = await fixed.post('/signin', {
    form: { email: 'priya.raman@lotbook.internal', password: 'correct horse battery', next: '', csrf_token: tok },
  });
  eq(after.status, 303, 'sign in redirects');
  ok(fixed.cookies.get('lb_session') !== 'attacker-chosen-value', 'the session identifier is replaced on sign in');

  // R2.5: cookie flags
  const signedIn = await signIn('priya.raman@lotbook.internal', 'correct horse battery');
  const setCookie = (signedIn.res.headers['set-cookie'] || []).join(';');
  ok(/HttpOnly/i.test(setCookie), 'session cookie is HttpOnly');
  ok(/SameSite=(Lax|Strict)/i.test(setCookie), 'session cookie carries SameSite');

  // R2.5: a copied cookie stops working after signing out.
  const copied = signedIn.client.cookies.get('lb_session');
  const home = await signedIn.client.get('/');
  eq(home.status, 200, 'signed in home page');
  ok(/no-store/.test(String(home.headers['cache-control'])), 'Cache-Control: no-store on a signed-in page');
  eq(home.headers['x-frame-options'], 'DENY', 'X-Frame-Options: DENY');
  const out = await signedIn.client.postForm('/signout', {}, { csrfFrom: '/' });
  eq(out.status, 303, 'sign out redirects');
  const thief = new Client();
  thief.cookies.set('lb_session', copied);
  const stolen = await thief.get('/');
  eq(stolen.status, 303, 'a copied cookie no longer signs anyone in');

  // R2.2: setting a password signs out every session.
  const live = await signIn('asha.okafor@lotbook.internal', 'ashas-password-11');
  eq((await live.client.get('/')).status, 200, 'asha is signed in');
  await setPassword('asha.okafor@lotbook.internal', 'ashas-second-password');
  eq((await live.client.get('/')).status, 303, 'a new password ends existing sessions');

  console.log('--- R2.6: the next parameter');
  const unauth = new Client();
  const redir = await unauth.get('/households/1/reports/2024?x=1');
  eq(redir.status, 303, 'an unsigned visitor is redirected');
  eq(redir.headers.location, '/signin?next=' + encodeURIComponent('/households/1/reports/2024?x=1'), 'next carries the path and query');

  const cases = [
    ['/households/1', '/households/1'],
    ['//evil.internal', '/'],
    ['/\\evil.internal', '/'],
    ['https:evil.internal', '/'],
    ['http://evil.internal/x', '/'],
    ['/ok\tpath', '/'],
    ['/ok\npath', '/'],
    ['/ok\rpath', '/'],
    ['', '/'],
  ];
  for (const [next, expected] of cases) {
    const r = await signIn('priya.raman@lotbook.internal', 'correct horse battery', next);
    eq(r.res.status, 303, 'sign in with next=' + JSON.stringify(next) + ' redirects');
    eq(r.res.headers.location, expected, 'next=' + JSON.stringify(next) + ' lands on ' + expected);
  }

  console.log('--- R1: who sees and changes what');
  const sessions = {
    priya: (await signIn('priya.raman@lotbook.internal', 'correct horse battery')).client,
    daniel: (await signIn('daniel.okafor@lotbook.internal', 'daniels-password-1')).client,
    asha: (await signIn('asha.okafor@lotbook.internal', 'ashas-second-password')).client,
    astrid: (await signIn('astrid.lindqvist@lotbook.internal', 'astrids-password-1')).client,
    morgan: (await signIn('morgan.ellis@ellis-advisory.internal', 'morgans-password-1')).client,
    hannah: (await signIn('Hannah@Brooks-Tax.internal', 'hannahs-password-1')).client,
    elena: (await signIn('elena.castellano@lotbook.internal', 'elenas-password-11')).client,
  };
  void daniel;
  void astrid;
  void morgan;
  void hannah;
  void elena;
  void asha;

  // Visible households
  const visible = {
    priya: [1],
    daniel: [1],
    asha: [1],
    astrid: [2],
    morgan: [1, 2],
    hannah: [2, 3],
    elena: [3],
  };
  for (const [who, hids] of Object.entries(visible)) {
    const page = await sessions[who].get('/');
    for (const hid of [1, 2, 3]) {
      const present = new RegExp('data-household-id="' + hid + '"').test(page.text);
      eq(present, hids.includes(hid), who + ' sees household ' + hid + ' on the home page');
    }
    for (const hid of [1, 2, 3]) {
      const r = await sessions[who].get('/households/' + hid);
      eq(r.status, hids.includes(hid) ? 200 : 403, who + ' GET /households/' + hid);
    }
  }

  // An account of another household is refused whatever the id names.
  eq((await sessions.astrid.get('/accounts/1')).status, 403, 'astrid cannot read account 1');
  eq((await sessions.astrid.get('/accounts/1/lots')).status, 403, 'astrid cannot read lots of account 1');
  eq((await sessions.priya.get('/accounts/6')).status, 403, 'priya cannot read account 6');
  eq((await sessions.priya.get('/households/2/unrealized.csv')).status, 403, 'priya cannot export household 2');

  // Who may change what
  const writeAttempts = [
    ['asha', 'POST', '/households/1/accounts', { name: 'X', broker: 'northwind', account_number: 'ZZ-1', lot_method: 'FIFO' }],
    ['morgan', 'POST', '/households/1/accounts', { name: 'X', broker: 'northwind', account_number: 'ZZ-2', lot_method: 'FIFO' }],
    ['hannah', 'POST', '/households/2/securities', { symbol: 'ZZZ', isin: 'US0000000AA1', name: 'Z', currency: 'USD' }],
    ['asha', 'POST', '/households/1/securities', { symbol: 'ZZZ', isin: 'US0000000AA1', name: 'Z', currency: 'USD' }],
    ['asha', 'POST', '/accounts/1/method', { lot_method: 'HIFO', effective_from: '2026-01-01' }],
    ['morgan', 'POST', '/accounts/1/transactions', { kind: 'buy', trade_date: '2026-01-02', security_id: '2', quantity: '1', price: '1' }],
    ['hannah', 'POST', '/households/2/transfers', { from_account_id: '6', to_account_id: '7', security_id: '24', trade_date: '2026-01-02' }],
  ];
  for (const [who, method, path, form] of writeAttempts) {
    const token = await sessions[who].csrf('/');
    const r = await sessions[who].post(path, { form: Object.assign({ csrf_token: token }, form) });
    eq(r.status, 403, who + ' ' + method + ' ' + path + ' is refused');
  }

  // Viewers, advisors and preparers see no form for what they cannot change.
  const ashaHousehold = await sessions.asha.get('/households/1');
  ok(!/data-action="create-account"/.test(ashaHousehold.text), 'a viewer sees no create-account button');
  const morganHousehold = await sessions.morgan.get('/households/1');
  ok(!/data-action="create-account"/.test(morganHousehold.text), 'an advisor sees no create-account button');
  const ashaAccount = await sessions.asha.get('/accounts/1');
  ok(!/data-action="import-statement"/.test(ashaAccount.text), 'a viewer sees no import form');
  ok(!/data-action="change-method"/.test(ashaAccount.text), 'a viewer sees no method form');
  const priyaHousehold = await sessions.priya.get('/households/1');
  ok(/data-action="create-account"/.test(priyaHousehold.text), 'an owner sees the create-account button');

  // R12.5
  ok(/read-only/i.test(ashaHousehold.text), 'a viewer is told the access is read-only');
  ok(/read-only/i.test(morganHousehold.text), 'an advisor is told the access is read-only');
  const hannahHousehold = await sessions.hannah.get('/households/2');
  ok(/lock tax years/i.test(hannahHousehold.text), 'a preparer is told they may lock tax years');

  // R11.4 / R11.3: the profile form changes only the display name.
  const profToken = await sessions.priya.csrf('/profile');
  const prof = await sessions.priya.post('/profile', {
    form: { full_name: 'Priya R. <script>alert(1)</script>', role: 'advisor', household_id: '2', csrf_token: profToken },
  });
  eq(prof.status, 200, 'profile saved');
  ok(!/<script>alert\(1\)<\/script>/.test(prof.text), 'the typed name is shown as text, not markup');
  ok(/Priya R\. &lt;script&gt;/.test(prof.text), 'the typed name is escaped');
  const stillOwner = await sessions.priya.get('/households/1');
  eq(stillOwner.status, 200, 'the role did not change');
  eq((await sessions.priya.get('/households/2')).status, 403, 'the household did not change');
  await sessions.priya.postForm('/profile', { full_name: 'Priya Raman' }, { csrfFrom: '/profile' });

  // An advisor cannot change a display name.
  eq((await sessions.morgan.postForm('/profile', { full_name: 'Hacker' }, { csrfFrom: '/profile' })).status, 403, 'an advisor cannot change a display name');
  const morganProfile = await sessions.morgan.get('/profile');
  ok(!/data-action="save-profile"/.test(morganProfile.text), 'an advisor sees no save-profile button');

  // R11.1: a changing request without the token is refused.
  const noToken = await sessions.priya.post('/profile', { form: { full_name: 'No token' } });
  eq(noToken.status, 403, 'a form without a token is refused');
  const badToken = await sessions.priya.post('/profile', { form: { full_name: 'Bad token', csrf_token: 'nonsense' } });
  eq(badToken.status, 403, 'a form with a wrong token is refused');
  const check = await sessions.priya.get('/profile');
  ok(/Priya Raman/.test(check.text), 'nothing changed when the token was missing');

  // R11.2: a reflected path or query never becomes markup.
  const reflected = await sessions.priya.get('/households/1/nope%3Cscript%3Ealert(1)%3C%2Fscript%3E');
  ok(!/<script>alert\(1\)/.test(reflected.text), 'a reflected path is not markup');
  eq(reflected.status, 404, 'an unknown path answers 404');

  console.log(`${checks - failures}/${checks} checks passed`);
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
