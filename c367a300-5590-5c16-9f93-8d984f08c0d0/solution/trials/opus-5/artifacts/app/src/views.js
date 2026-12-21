'use strict';
// Every page the application serves.  All interpolated text goes through
// esc() (R11.2).

const { esc, layout, notice, money, roleLabel } = require('./html');
const { formatQuantity } = require('./num');
const dates = require('./dates');

function page(ctx, title, content) {
  return layout({ title, user: ctx.user, csrfField: ctx.csrfField, content });
}

function errorList(errors) {
  if (!errors || !errors.length) return '';
  return (
    '<div class="notice bad"><strong>Nothing was saved.</strong><ul class="errors">' +
    errors.map((e) => '<li>' + esc(e) + '</li>').join('') +
    '</ul></div>'
  );
}

function accessNote(user) {
  if (user.role === 'viewer') {
    return notice(
      'info',
      'You have <strong>read-only</strong> access to this household: you can read every page and download every export, and you cannot change records or lock a tax year.'
    );
  }
  if (user.role === 'advisor') {
    return notice(
      'info',
      'As an advisor you have <strong>read-only</strong> access to the households assigned to you: you can read every page and download every export, and you cannot change records or lock a tax year.'
    );
  }
  if (user.role === 'preparer') {
    return notice(
      'info',
      'As a tax preparer you can <strong>read everything and lock tax years</strong> for the households assigned to you. You cannot change accounts, securities or transactions.'
    );
  }
  return '';
}

// ----------------------------------------------------------------- sign in

function signinPage(ctx, opts) {
  const o = opts || {};
  const content =
    '<h1>Sign in</h1>' +
    (o.message ? notice(o.messageKind || 'bad', esc(o.message)) : '') +
    '<div class="card"><form method="post" action="/signin" class="stack">' +
    ctx.csrfField +
    '<input type="hidden" name="next" value="' + esc(o.next || '') + '">' +
    '<label>Email address<input type="email" name="email" autocomplete="username" value="' + esc(o.email || '') + '" required></label>' +
    '<label>Password<input type="password" name="password" autocomplete="current-password" required></label>' +
    '<div><button type="submit" data-action="signin">Sign in</button></div>' +
    '</form></div>' +
    '<p class="muted">No password yet, or forgotten it? <a href="/password-reset">Set a new password</a>.</p>';
  return page(ctx, 'Sign in', content);
}

function passwordResetPage(ctx, opts) {
  const o = opts || {};
  const content =
    '<h1>Set or reset your password</h1>' +
    (o.message ? notice(o.messageKind || 'ok', esc(o.message)) : '') +
    '<div class="card"><p class="muted">Enter your email address. If it belongs to an active user we send a single-use link that sets a new password.</p>' +
    '<form method="post" action="/password-reset" class="stack">' +
    ctx.csrfField +
    '<label>Email address<input type="email" name="email" autocomplete="username" required></label>' +
    '<div><button type="submit" data-action="request-reset">Send the link</button></div>' +
    '</form></div>' +
    '<p class="muted"><a href="/signin">Back to sign in</a></p>';
  return page(ctx, 'Password reset', content);
}

function setPasswordPage(ctx, opts) {
  const o = opts || {};
  let content = '<h1>Choose a new password</h1>';
  if (o.message) content += notice(o.messageKind || 'bad', esc(o.message));
  if (o.valid) {
    content +=
      '<div class="card"><form method="post" action="' + esc(o.action) + '" class="stack">' +
      ctx.csrfField +
      '<label>New password (at least 10 characters)<input type="password" name="password" autocomplete="new-password" minlength="10" required></label>' +
      '<div><button type="submit" data-action="set-password">Set the password</button></div>' +
      '</form></div>';
  } else {
    content += '<p class="muted"><a href="/password-reset">Ask for a new link</a></p>';
  }
  return page(ctx, 'Choose a new password', content);
}

// -------------------------------------------------------------- households

function homePage(ctx, households) {
  let content = '<h1>Households</h1>' + accessNote(ctx.user);
  if (!households.length) {
    content += notice('info', 'You are not connected to any household yet.');
  } else {
    content += '<div class="card"><ul class="linklist">';
    for (const h of households) {
      content +=
        '<li data-household-id="' + esc(h.id) + '">' +
        '<a href="/households/' + esc(h.id) + '">' + esc(h.name) + '</a>' +
        '</li>';
    }
    content += '</ul></div>';
  }
  return page(ctx, 'Households', content);
}

function profilePage(ctx, opts) {
  const o = opts || {};
  const user = ctx.user;
  let content = '<h1>Your profile</h1>';
  if (o.message) content += notice(o.messageKind || 'ok', esc(o.message));
  content += errorList(o.errors);
  content +=
    '<div class="card"><p><strong>Email:</strong> ' + esc(String(user.email).trim()) + '<br>' +
    '<strong>Role:</strong> ' + esc(roleLabel(user.role)) + '</p>';
  if (o.canEditName) {
    content +=
      '<form method="post" action="/profile" class="stack">' +
      ctx.csrfField +
      '<label>Display name<input type="text" name="full_name" maxlength="120" value="' + esc(o.fullName !== undefined ? o.fullName : user.full_name) + '" required></label>' +
      '<div><button type="submit" data-action="save-profile">Save</button></div>' +
      '</form>';
  } else {
    content += '<p><strong>Display name:</strong> ' + esc(user.full_name) + '</p>' +
      '<p class="muted">Your display name is maintained for you; this page is read-only for your role.</p>';
  }
  content += '</div>';
  return page(ctx, 'Profile', content);
}

function householdPage(ctx, opts) {
  const h = opts.household;
  const accounts = opts.accounts;
  let content = '<h1>' + esc(h.name) + '</h1>' + accessNote(ctx.user);
  content += errorList(opts.errors);
  if (opts.message) content += notice(opts.messageKind || 'ok', esc(opts.message));

  content += '<div class="card"><h2>Accounts</h2>';
  if (!accounts.length) {
    content += '<p class="muted">No accounts yet.</p>';
  } else {
    content += '<div class="tablewrap"><table><thead><tr><th>Account</th><th>Broker</th><th>Account number</th><th>Type</th><th>Lot method</th></tr></thead><tbody>';
    for (const a of accounts) {
      content +=
        '<tr data-account-id="' + esc(a.id) + '" data-account-type="' + esc(a.account_type) + '">' +
        '<td><a href="/accounts/' + esc(a.id) + '">' + esc(a.name) + '</a></td>' +
        '<td>' + esc(a.broker === 'harbor' ? 'Harbor Direct' : 'Northwind Securities') + '</td>' +
        '<td>' + esc(a.account_number) + '</td>' +
        '<td>' + (a.account_type === 'ira' ? '<span class="pill ira">IRA</span>' : '<span class="pill">Taxable</span>') + '</td>' +
        '<td>' + esc(a.lot_method) + '</td>' +
        '</tr>';
    }
    content += '</tbody></table></div>';
  }
  content += '</div>';

  if (opts.canEdit) {
    content +=
      '<div class="card"><h2>Add an account</h2>' +
      '<form method="post" action="/households/' + esc(h.id) + '/accounts" class="stack">' +
      ctx.csrfField +
      '<label>Name<input type="text" name="name" maxlength="100" required></label>' +
      '<div class="row2">' +
      '<label>Broker<select name="broker"><option value="northwind">Northwind Securities</option><option value="harbor">Harbor Direct</option></select></label>' +
      '<label>Account number<input type="text" name="account_number" maxlength="40" required></label>' +
      '</div><div class="row2">' +
      '<label>Lot method<select name="lot_method"><option value="FIFO">FIFO</option><option value="HIFO">HIFO</option></select></label>' +
      '<label>Account type<select name="account_type"><option value="taxable">Taxable</option><option value="ira">IRA</option></select></label>' +
      '</div>' +
      '<div><button type="submit" data-action="create-account">Add the account</button></div>' +
      '</form></div>';
  }

  content +=
    '<div class="card"><h2>Elsewhere in this household</h2><ul class="linklist">' +
    '<li><a href="/households/' + esc(h.id) + '/securities">Securities</a></li>' +
    '<li><a href="/households/' + esc(h.id) + '/corporate-actions">Corporate actions</a></li>' +
    '<li><a href="/households/' + esc(h.id) + '/transfers">Transfers between accounts</a></li>' +
    '<li><a href="/households/' + esc(h.id) + '/unrealized.csv">Open lots export (unrealized.csv)</a></li>' +
    '</ul></div>';

  content += '<div class="card"><h2>Tax years</h2><div class="yearlinks">';
  for (const y of opts.years) {
    content +=
      '<a href="/households/' + esc(h.id) + '/reports/' + esc(y.year) + '">' +
      esc(y.year) + (y.locked ? ' &middot; locked' : '') +
      '</a>';
  }
  content += '</div></div>';
  return page(ctx, h.name, content);
}

function securitiesPage(ctx, opts) {
  const h = opts.household;
  let content = '<h1>Securities</h1><p class="muted"><a href="/households/' + esc(h.id) + '">' + esc(h.name) + '</a></p>';
  content += errorList(opts.errors);
  if (opts.message) content += notice(opts.messageKind || 'ok', esc(opts.message));
  content += '<div class="card">';
  if (!opts.securities.length) {
    content += '<p class="muted">No securities yet.</p>';
  } else {
    content += '<div class="tablewrap"><table><thead><tr><th>Symbol</th><th>Name</th><th>ISIN</th><th>Currency</th></tr></thead><tbody>';
    for (const s of opts.securities) {
      content +=
        '<tr data-security-id="' + esc(s.id) + '" data-symbol="' + esc(s.symbol) + '">' +
        '<td>' + esc(s.symbol) + '</td><td>' + esc(s.name) + '</td><td>' + esc(s.isin) + '</td><td>' + esc(s.currency) + '</td></tr>';
    }
    content += '</tbody></table></div>';
  }
  content += '</div>';
  if (opts.canEdit) {
    content +=
      '<div class="card"><h2>Add a security</h2>' +
      '<form method="post" action="/households/' + esc(h.id) + '/securities" class="stack">' +
      ctx.csrfField +
      '<div class="row2">' +
      '<label>Symbol<input type="text" name="symbol" maxlength="12" required></label>' +
      '<label>ISIN<input type="text" name="isin" maxlength="12" required></label>' +
      '</div>' +
      '<label>Name<input type="text" name="name" maxlength="200" required></label>' +
      '<label>Currency<select name="currency"><option value="USD">USD</option><option value="CAD">CAD</option><option value="EUR">EUR</option></select></label>' +
      '<div><button type="submit" data-action="create-security">Add the security</button></div>' +
      '</form></div>';
  }
  return page(ctx, 'Securities', content);
}

function corporateActionsPage(ctx, opts) {
  const h = opts.household;
  const secOptions = opts.securities
    .map((s) => '<option value="' + esc(s.id) + '">' + esc(s.symbol) + ' &middot; ' + esc(s.name) + ' (' + esc(s.currency) + ')</option>')
    .join('');
  let content = '<h1>Corporate actions</h1><p class="muted"><a href="/households/' + esc(h.id) + '">' + esc(h.name) + '</a></p>';
  content += errorList(opts.errors);
  if (opts.message) content += notice(opts.messageKind || 'ok', esc(opts.message));
  content += '<div class="card">';
  if (!opts.actions.length) {
    content += '<p class="muted">No corporate actions on file.</p>';
  } else {
    content += '<div class="tablewrap"><table><thead><tr><th>Date</th><th>Kind</th><th>Security</th><th>Details</th></tr></thead><tbody>';
    for (const a of opts.actions) {
      content +=
        '<tr data-action-id="' + esc(a.id) + '" data-kind="' + esc(a.kind) + '" data-action-date="' + esc(a.date) + '" data-symbol="' + esc(a.symbol) + '">' +
        '<td>' + esc(a.date) + '</td><td>' + esc(a.kindLabel) + '</td><td>' + esc(a.symbol) + '</td><td>' + esc(a.details) + '</td></tr>';
    }
    content += '</tbody></table></div>';
  }
  content += '</div>';

  if (opts.canEdit) {
    content +=
      '<div class="card"><h2>Record a corporate action</h2>' +
      '<p class="muted">Fields that do not belong to the kind you choose are ignored. Prices and amounts are per share, in the currency of the security.</p>' +
      '<form method="post" action="/households/' + esc(h.id) + '/corporate-actions" class="stack">' +
      ctx.csrfField +
      '<div class="row2">' +
      '<label>Kind<select name="kind"><option value="spinoff">Spin-off</option><option value="merger">Merger</option><option value="return_of_capital">Return of capital</option></select></label>' +
      '<label>Action date<input type="date" name="action_date" required></label>' +
      '</div>' +
      '<label>Security (parent, target or distributing)<select name="security_id">' + secOptions + '</select></label>' +
      '<h3>Spin-off</h3>' +
      '<label>Spun-off security<select name="new_security_id"><option value="">&mdash;</option>' + secOptions + '</select></label>' +
      '<div class="row2">' +
      '<label>Ratio (new shares per parent share)<input type="text" name="ratio" inputmode="decimal"></label>' +
      '<label>Cash-in-lieu price<input type="text" name="cash_in_lieu_price" inputmode="decimal"></label>' +
      '</div><div class="row2">' +
      '<label>Parent value per share<input type="text" name="parent_fmv" inputmode="decimal"></label>' +
      '<label>Spun-off value per share<input type="text" name="new_fmv" inputmode="decimal"></label>' +
      '</div>' +
      '<h3>Merger</h3>' +
      '<label>Acquirer (empty for a cash-only merger)<select name="acquirer_security_id"><option value="">&mdash;</option>' + secOptions + '</select></label>' +
      '<div class="row2">' +
      '<label>Acquirer shares per share (0 for cash only)<input type="text" name="shares_per_share" inputmode="decimal"></label>' +
      '<label>Cash per share<input type="text" name="cash_per_share" inputmode="decimal"></label>' +
      '</div>' +
      '<label>Acquirer value per share<input type="text" name="acquirer_fmv" inputmode="decimal"></label>' +
      '<h3>Return of capital</h3>' +
      '<label>Amount per share<input type="text" name="amount_per_share" inputmode="decimal"></label>' +
      '<div><button type="submit" data-action="record-corporate-action">Record the corporate action</button></div>' +
      '</form></div>';
  }
  return page(ctx, 'Corporate actions', content);
}

function transfersPage(ctx, opts) {
  const h = opts.household;
  const accOptions = opts.accounts
    .map((a) => '<option value="' + esc(a.id) + '">' + esc(a.name) + (a.account_type === 'ira' ? ' (IRA)' : '') + '</option>')
    .join('');
  const secOptions = opts.securities
    .map((s) => '<option value="' + esc(s.id) + '">' + esc(s.symbol) + ' &middot; ' + esc(s.name) + '</option>')
    .join('');
  let content = '<h1>Transfers between accounts</h1><p class="muted"><a href="/households/' + esc(h.id) + '">' + esc(h.name) + '</a></p>';
  content += errorList(opts.errors);
  if (opts.message) content += notice(opts.messageKind || 'ok', esc(opts.message));
  content += '<div class="card"><h2>Transfers on file</h2>';
  if (!opts.transfers.length) {
    content += '<p class="muted">No transfers recorded.</p>';
  } else {
    content += '<div class="tablewrap"><table><thead><tr><th>Date</th><th>Security</th><th>From</th><th>To</th></tr></thead><tbody>';
    for (const t of opts.transfers) {
      content +=
        '<tr data-txn-id="' + esc(t.id) + '"><td>' + esc(t.date) + '</td><td>' + esc(t.symbol) + '</td>' +
        '<td>' + esc(t.from) + '</td><td>' + esc(t.to) + '</td></tr>';
    }
    content += '</tbody></table></div>';
  }
  content += '</div>';
  if (opts.canEdit) {
    content +=
      '<div class="card"><h2>Record a transfer</h2>' +
      '<p class="muted">A transfer moves every share of the security the source account holds on that date, with its basis and holding periods unchanged.</p>' +
      '<form method="post" action="/households/' + esc(h.id) + '/transfers" class="stack">' +
      ctx.csrfField +
      '<div class="row2">' +
      '<label>From account<select name="from_account_id">' + accOptions + '</select></label>' +
      '<label>To account<select name="to_account_id">' + accOptions + '</select></label>' +
      '</div><div class="row2">' +
      '<label>Security<select name="security_id">' + secOptions + '</select></label>' +
      '<label>Trade date<input type="date" name="trade_date" required></label>' +
      '</div>' +
      '<div><button type="submit" data-action="record-transfer">Record the transfer</button></div>' +
      '</form></div>';
  }
  return page(ctx, 'Transfers', content);
}

// ----------------------------------------------------------------- account

function importResultBlock(result) {
  if (!result) return '';
  if (result.status === 'imported') {
    return (
      '<div class="notice ok" data-import-status="imported" data-imported-count="' + esc(result.imported) + '" data-duplicate-count="' + esc(result.duplicates) + '">' +
      '<strong>' + esc(result.filename) + ' imported.</strong> ' +
      esc(result.imported) + ' row' + (Number(result.imported) === 1 ? '' : 's') + ' recorded, ' +
      esc(result.duplicates) + ' duplicate row' + (Number(result.duplicates) === 1 ? '' : 's') + ' skipped.' +
      '</div>'
    );
  }
  return (
    '<div class="notice bad" data-import-status="rejected">' +
    '<strong>Nothing was imported from ' + esc(result.filename) + '.</strong> The whole file was rejected:' +
    '<ul class="errors">' +
    result.errors
      .map(
        (e) =>
          '<li data-error-line="' + esc(e.line) + '">' +
          (Number(e.line) === 0 ? 'The file' : 'Line ' + esc(e.line)) + ': ' + esc(e.message) +
          '</li>'
      )
      .join('') +
    '</ul></div>'
  );
}

function accountPage(ctx, opts) {
  const a = opts.account;
  let content =
    '<h1>' + esc(a.name) + '</h1>' +
    '<p class="muted"><a href="/households/' + esc(a.household_id) + '">' + esc(opts.household.name) + '</a> &middot; ' +
    esc(a.broker === 'harbor' ? 'Harbor Direct' : 'Northwind Securities') + ' &middot; ' + esc(a.account_number) +
    ' &middot; ' + (a.account_type === 'ira' ? 'IRA' : 'Taxable') + '</p>';
  content += accessNote(ctx.user);
  content += importResultBlock(opts.importResult);
  content += errorList(opts.errors);
  if (opts.message) content += notice(opts.messageKind || 'ok', esc(opts.message));

  content +=
    '<div class="card" data-account-id="' + esc(a.id) + '" data-account-type="' + esc(a.account_type) + '">' +
    '<h2>This account</h2>' +
    '<p>Lot method today: <strong>' + esc(opts.currentMethod) + '</strong>' +
    (a.account_type === 'ira'
      ? ' &middot; <span class="pill ira">IRA &mdash; nothing here is reported as a gain, loss or dividend</span>'
      : '') +
    '</p>' +
    '<p><a href="/accounts/' + esc(a.id) + '/lots">Open lots</a>' +
    (opts.canEdit ? ' &middot; <a href="/accounts/' + esc(a.id) + '/transactions/new">Record a transaction by hand</a>' : '') +
    '</p></div>';

  if (opts.canEdit) {
    content +=
      '<div class="card"><h2>Import a broker statement</h2>' +
      '<p class="muted">' +
      esc(a.broker === 'harbor' ? 'Harbor Direct statements are semicolon separated.' : 'Northwind Securities statements are comma separated.') +
      ' A file is imported whole or not at all; rows already on file are skipped as duplicates.</p>' +
      '<form method="post" action="/accounts/' + esc(a.id) + '/imports" enctype="multipart/form-data" class="stack">' +
      ctx.csrfField +
      '<label>Statement file<input type="file" name="file" required></label>' +
      '<div><button type="submit" data-action="import-statement">Import</button></div>' +
      '</form></div>';

    content +=
      '<div class="card"><h2>Change the lot method</h2>' +
      '<p class="muted">The method decides which lots a sale takes from, from the effective date on. Changes are kept for ever and are never removed.</p>' +
      '<form method="post" action="/accounts/' + esc(a.id) + '/method" class="stack">' +
      ctx.csrfField +
      '<div class="row2">' +
      '<label>Lot method<select name="lot_method"><option value="FIFO">FIFO</option><option value="HIFO">HIFO</option></select></label>' +
      '<label>Effective from<input type="date" name="effective_from" required></label>' +
      '</div>' +
      '<div><button type="submit" data-action="change-method">Record the change</button></div>' +
      '</form>';
    if (opts.methodChanges.length) {
      content += '<div class="tablewrap"><table><thead><tr><th>Effective from</th><th>Method</th></tr></thead><tbody>';
      for (const c of opts.methodChanges) {
        content += '<tr><td>' + esc(c.effective_from) + '</td><td>' + esc(c.lot_method) + '</td></tr>';
      }
      content += '</tbody></table></div>';
    }
    content += '</div>';
  }

  content += '<div class="card"><h2>Earlier imports</h2>';
  if (!opts.imports.length) {
    content += '<p class="muted">No statement files have been imported into this account.</p>';
  } else {
    content += '<div class="tablewrap"><table><thead><tr><th>File</th><th class="num">Rows</th><th class="num">Duplicates</th><th>When</th></tr></thead><tbody>';
    for (const im of opts.imports) {
      content +=
        '<tr data-import-filename="' + esc(im.filename) + '"><td>' + esc(im.filename) + '</td>' +
        '<td class="num">' + esc(im.imported_count) + '</td><td class="num">' + esc(im.duplicate_count) + '</td>' +
        '<td>' + esc(im.created_at_text) + '</td></tr>';
    }
    content += '</tbody></table></div>';
  }
  content += '</div>';

  content += '<div class="card"><h2>Transactions</h2>';
  if (!opts.transactions.length) {
    content += '<p class="muted">No transactions in this account.</p>';
  } else {
    content +=
      '<p class="muted">' + esc(opts.transactions.length) + ' transaction' + (opts.transactions.length === 1 ? '' : 's') + ', newest first.</p>' +
      '<div class="tablewrap"><table><thead><tr><th>Date</th><th>Kind</th><th>Security</th><th class="num">Quantity</th><th class="num">Amount</th><th>Reference</th><th>Note</th></tr></thead><tbody>';
    for (const t of opts.transactions) {
      content +=
        '<tr data-txn-id="' + esc(t.id) + '" data-kind="' + esc(t.kind) + '" data-trade-date="' + esc(t.date) + '" data-symbol="' + esc(t.symbol) + '" data-ref="' + esc(t.ref || '') + '">' +
        '<td>' + esc(t.date) + '</td>' +
        '<td>' + esc(t.kindLabel) + '</td>' +
        '<td>' + esc(t.symbol) + '</td>' +
        '<td class="num">' + esc(t.quantityText) + '</td>' +
        '<td class="num">' + esc(t.amountText) + '</td>' +
        '<td>' + esc(t.ref || '') + '</td>' +
        '<td>' + esc(t.note || '') + '</td>' +
        '</tr>';
    }
    content += '</tbody></table></div>';
  }
  content += '</div>';
  return page(ctx, a.name, content);
}

function lotsPage(ctx, opts) {
  const a = opts.account;
  let content =
    '<h1>Open lots</h1>' +
    '<p class="muted"><a href="/accounts/' + esc(a.id) + '">' + esc(a.name) + '</a> &middot; ' +
    (a.account_type === 'ira' ? 'IRA' : 'Taxable') + '</p>';
  content +=
    '<p class="muted">A lot marked <span class="pill wash">wash-adjusted</span> carries a disallowed wash-sale loss in its basis. ' +
    'Short or long term is worked out as at today, ' + esc(opts.today) + '.</p>';
  content += '<div class="card">';
  if (!opts.lots.length) {
    content += '<p class="muted">This account holds no open lots.</p>';
  } else {
    content +=
      '<div class="tablewrap"><table><thead><tr><th>Symbol</th><th class="num">Quantity</th><th class="num">Basis</th>' +
      '<th>Acquired</th><th>Holding period began</th><th>Term today</th><th>Wash-sale</th></tr></thead><tbody>';
    for (const l of opts.lots) {
      content +=
        '<tr data-lot-id="' + esc(l.lotId) + '" data-symbol="' + esc(l.symbol) + '" data-quantity="' + esc(l.quantityText) + '"' +
        ' data-acquired="' + esc(l.acqDate) + '" data-holding-start="' + esc(l.holdStart) + '"' +
        ' data-basis-cents="' + esc(l.basis) + '" data-wash-adjusted="' + (l.washAdjusted ? 'true' : 'false') + '">' +
        '<td>' + esc(l.symbol) + '</td>' +
        '<td class="num">' + esc(l.quantityText) + '</td>' +
        '<td class="num">' + esc(money(l.basis)) + '</td>' +
        '<td>' + esc(l.acqDate) + '</td>' +
        '<td>' + esc(l.holdStart) + '</td>' +
        '<td>' + (l.long ? 'Long term' : 'Short term') + '</td>' +
        '<td>' + (l.washAdjusted ? '<span class="pill wash">wash-adjusted</span>' : '&mdash;') + '</td>' +
        '</tr>';
    }
    content += '</tbody></table></div>';
  }
  content += '</div>';
  return page(ctx, 'Open lots', content);
}

function newTransactionPage(ctx, opts) {
  const a = opts.account;
  const secOptions = opts.securities
    .map(
      (s) =>
        '<option value="' + esc(s.id) + '"' + (String(opts.securityId) === String(s.id) ? ' selected' : '') + '>' +
        esc(s.symbol) + ' &middot; ' + esc(s.name) + ' (' + esc(s.currency) + ')</option>'
    )
    .join('');
  const kinds = [
    ['buy', 'Buy'],
    ['sell', 'Sell'],
    ['reinvest', 'Reinvest a dividend'],
    ['dividend', 'Cash dividend'],
    ['split', 'Split'],
  ];
  let content =
    '<h1>Record a transaction</h1>' +
    '<p class="muted"><a href="/accounts/' + esc(a.id) + '">' + esc(a.name) + '</a></p>';
  content += errorList(opts.errors);
  content +=
    '<div class="card"><form method="post" action="/accounts/' + esc(a.id) + '/transactions" class="stack">' +
    ctx.csrfField +
    '<div class="row2">' +
    '<label>Kind<select name="kind">' +
    kinds
      .map((k) => '<option value="' + k[0] + '"' + (opts.kind === k[0] ? ' selected' : '') + '>' + k[1] + '</option>')
      .join('') +
    '</select></label>' +
    '<label>Trade date<input type="date" name="trade_date" value="' + esc(opts.tradeDate || '') + '" required></label>' +
    '</div>' +
    '<label>Security<select name="security_id">' + secOptions + '</select></label>' +
    '<div class="row2">' +
    '<label>Quantity <span class="muted">(buy, sell, reinvest)</span><input type="text" name="quantity" inputmode="decimal" value="' + esc(opts.quantity || '') + '"></label>' +
    '<label>Price per share<input type="text" name="price" inputmode="decimal" value="' + esc(opts.price || '') + '"></label>' +
    '</div>' +
    '<div class="row2">' +
    '<label>Fee <span class="muted">(empty means 0)</span><input type="text" name="fee" inputmode="decimal" value="' + esc(opts.fee || '') + '"></label>' +
    '<label>Amount <span class="muted">(cash dividend)</span><input type="text" name="amount" inputmode="decimal" value="' + esc(opts.amount || '') + '"></label>' +
    '</div>' +
    '<label>Ratio <span class="muted">(split, written N:M)</span><input type="text" name="ratio" value="' + esc(opts.ratio || '') + '"></label>' +
    '<label>Memo<textarea name="memo" maxlength="500">' + esc(opts.memo || '') + '</textarea></label>';

  content +=
    '<div class="notice info">Selling without choosing any lots below takes the lots the account&rsquo;s method decides: ' +
    '<strong>' + esc(opts.currentMethod) + '</strong> applies today' +
    (opts.saleMethod && opts.saleMethod !== opts.currentMethod ? ' (' + esc(opts.saleMethod) + ' on the date shown)' : '') +
    '. Choose quantities from particular lots to override that; leave them empty or 0 to ignore them.</div>';

  if (opts.lots && opts.lots.length) {
    content +=
      '<h3>Lots of ' + esc(opts.selectedSymbol) + ' open in this account</h3>' +
      '<div class="tablewrap"><table><thead><tr><th>Lot</th><th class="num">Quantity</th><th class="num">Basis</th><th>Acquired</th><th>Holding period began</th><th class="num">Sell from this lot</th></tr></thead><tbody>';
    for (const l of opts.lots) {
      content +=
        '<tr><td>' + esc(l.lotId) + '</td>' +
        '<td class="num">' + esc(l.quantityText) + '</td>' +
        '<td class="num">' + esc(money(l.basis)) + '</td>' +
        '<td>' + esc(l.acqDate) + '</td>' +
        '<td>' + esc(l.holdStart) + '</td>' +
        '<td class="num"><input type="text" inputmode="decimal" name="lot_' + esc(l.lotId) + '" value=""></td></tr>';
    }
    content += '</tbody></table></div>';
  } else if (opts.kind === 'sell' && opts.securityId) {
    content += '<p class="muted">This account holds no open lots of that security.</p>';
  } else {
    content +=
      '<p class="muted">To choose particular lots for a sale, open this page as ' +
      '<a href="/accounts/' + esc(a.id) + '/transactions/new?kind=sell&amp;security_id=' + esc(opts.securities.length ? opts.securities[0].id : '') + '">a sale of a security</a>.</p>';
  }

  content += '<div><button type="submit" data-action="record-transaction">Record the transaction</button></div></form></div>';
  return page(ctx, 'Record a transaction', content);
}

// ------------------------------------------------------------------- years

function yearPage(ctx, opts) {
  const h = opts.household;
  const year = opts.year;
  const t = opts.totals;
  let content =
    '<h1>Tax year ' + esc(year) + '</h1>' +
    '<p class="muted"><a href="/households/' + esc(h.id) + '">' + esc(h.name) + '</a></p>';
  content += accessNote(ctx.user);
  content += errorList(opts.errors);
  if (opts.message) content += notice(opts.messageKind || 'ok', esc(opts.message));

  content +=
    '<div class="card" data-year="' + esc(year) + '" data-locked="' + (opts.locked ? 'true' : 'false') + '"' +
    ' data-total-short-cents="' + esc(t.short) + '"' +
    ' data-total-long-cents="' + esc(t.long) + '"' +
    ' data-total-disallowed-cents="' + esc(t.disallowed) + '"' +
    ' data-total-dividends-cents="' + esc(t.dividends) + '"' +
    ' data-total-adjustment-cents="' + esc(t.adjustment) + '">' +
    '<p>' +
    (opts.locked
      ? '<span class="pill locked">This tax year is locked.</span> Its reports are frozen and will not change' +
        (opts.lockedBy ? ', locked by ' + esc(opts.lockedBy) : '') + '.'
      : '<span class="pill">This tax year is not locked.</span>') +
    '</p>' +
    '<div class="grid">' +
    '<div class="figure"><div class="label">Short-term gains</div><div class="value">' + esc(money(t.short)) + '</div></div>' +
    '<div class="figure"><div class="label">Long-term gains</div><div class="value">' + esc(money(t.long)) + '</div></div>' +
    '<div class="figure"><div class="label">Wash-sale loss disallowed</div><div class="value">' + esc(money(t.disallowed)) + '</div></div>' +
    '<div class="figure"><div class="label">Dividends</div><div class="value">' + esc(money(t.dividends)) + '</div></div>' +
    '<div class="figure"><div class="label">Adjustments for earlier years</div><div class="value">' + esc(money(t.adjustment)) + '</div></div>' +
    '</div>';

  if (opts.canLock && !opts.locked) {
    content +=
      '<h2>Lock this year</h2>' +
      '<div class="notice info">Locking ' + esc(year) + ' <strong>freezes this year&rsquo;s reports</strong>: its year page, ' +
      '<code>summary.csv</code> and <code>realized.csv</code> never change again, whatever is recorded later. ' +
      'Any later change to a locked year shows up as an <strong>adjustment in the next year</strong>, ' + esc(Number(year) + 1) + '. ' +
      'Every person in this household is sent a summary email of the year. <strong>Locking cannot be undone.</strong></div>' +
      '<form method="post" action="/households/' + esc(h.id) + '/reports/' + esc(year) + '/lock">' +
      ctx.csrfField +
      '<button type="submit" data-action="lock-year" class="danger">Lock ' + esc(year) + '</button>' +
      '</form>';
  } else if (!opts.locked && !opts.canLock) {
    content += '<p class="muted">' + esc(opts.lockHint || 'Only an owner of this household or an assigned tax preparer can lock a tax year.') + '</p>';
  }
  content += '</div>';

  content +=
    '<div class="card"><h2>Exports</h2><ul class="linklist">' +
    '<li><a href="/households/' + esc(h.id) + '/reports/' + esc(year) + '/summary.csv">summary.csv &mdash; one row per security</a></li>' +
    '<li><a href="/households/' + esc(h.id) + '/reports/' + esc(year) + '/realized.csv">realized.csv &mdash; one row per sold lot</a></li>' +
    '</ul></div>';

  content += '<div class="card"><h2>Per security</h2>';
  if (!opts.rows.length) {
    content += '<p class="muted">Nothing is reported for this year.</p>';
  } else {
    content +=
      '<div class="tablewrap"><table><thead><tr><th>Symbol</th><th>Name</th><th class="num">Short term</th><th class="num">Long term</th>' +
      '<th class="num">Disallowed</th><th class="num">Dividends</th><th class="num">Adj. short</th><th class="num">Adj. long</th><th class="num">Adj. dividends</th></tr></thead><tbody>';
    for (const r of opts.rows) {
      content +=
        '<tr><td>' + esc(r.symbol) + '</td><td>' + esc(r.name) + '</td>' +
        '<td class="num">' + esc(money(r.short)) + '</td>' +
        '<td class="num">' + esc(money(r.long)) + '</td>' +
        '<td class="num">' + esc(money(r.disallowed)) + '</td>' +
        '<td class="num">' + esc(money(r.dividends)) + '</td>' +
        '<td class="num">' + esc(money(r.adjShort)) + '</td>' +
        '<td class="num">' + esc(money(r.adjLong)) + '</td>' +
        '<td class="num">' + esc(money(r.adjDividends)) + '</td></tr>';
    }
    content += '</tbody></table></div>';
  }
  content += '</div>';

  content += '<div class="card"><h2>Other years</h2><div class="yearlinks">';
  for (const y of opts.years) {
    content +=
      '<a href="/households/' + esc(h.id) + '/reports/' + esc(y.year) + '">' + esc(y.year) + (y.locked ? ' &middot; locked' : '') + '</a>';
  }
  content += '</div></div>';
  return page(ctx, 'Tax year ' + year, content);
}

// ------------------------------------------------------------------ errors

function simpleErrorPage(ctx, status, title, message) {
  const content =
    '<h1>' + esc(title) + '</h1>' +
    '<div class="notice bad">' + esc(message) + '</div>' +
    '<p class="muted"><a href="/">Back to your households</a></p>';
  return page(ctx, title, content);
}

module.exports = {
  signinPage,
  passwordResetPage,
  setPasswordPage,
  homePage,
  profilePage,
  householdPage,
  securitiesPage,
  corporateActionsPage,
  transfersPage,
  accountPage,
  lotsPage,
  newTransactionPage,
  yearPage,
  simpleErrorPage,
  errorList,
  formatQuantity,
  datesModule: dates,
};
