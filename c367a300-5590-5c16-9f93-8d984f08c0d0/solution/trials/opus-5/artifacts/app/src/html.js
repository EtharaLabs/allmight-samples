'use strict';
// HTML rendering.  Everything a person typed or uploaded goes through esc()
// (R11.2); nothing in this file ever concatenates raw request data.

function esc(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function attr(value) {
  return esc(value);
}

const STYLE = `
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:#f4f6f8;color:#16202a;font:16px/1.5 "Segoe UI",system-ui,-apple-system,"Helvetica Neue",Arial,sans-serif;overflow-wrap:anywhere}
a{color:#15497a}
header.top{background:#14324f;color:#fff;padding:.75rem 1rem}
header.top .bar{max-width:1180px;margin:0 auto;display:flex;flex-wrap:wrap;gap:.75rem;align-items:center;justify-content:space-between}
header.top a{color:#fff;text-decoration:none}
header.top .brand{font-weight:700;font-size:1.15rem;letter-spacing:.02em}
header.top nav{display:flex;flex-wrap:wrap;gap:.9rem;align-items:center;font-size:.95rem}
main{max-width:1180px;margin:0 auto;padding:1rem}
h1{font-size:1.5rem;margin:.2rem 0 1rem}
h2{font-size:1.15rem;margin:1.4rem 0 .6rem}
h3{font-size:1rem;margin:1rem 0 .4rem}
.card{background:#fff;border:1px solid #d9e0e7;border-radius:10px;padding:1rem;margin-bottom:1rem}
.muted{color:#5b6b7b;font-size:.92rem}
.tablewrap{overflow-x:auto;-webkit-overflow-scrolling:touch}
table{border-collapse:collapse;width:100%;font-size:.93rem;min-width:min-content}
th,td{text-align:left;padding:.42rem .55rem;border-bottom:1px solid #e3e8ed;vertical-align:top}
th{background:#eef2f6;font-weight:600;white-space:nowrap}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
form.stack{display:flex;flex-direction:column;gap:.7rem;max-width:34rem}
.row2{display:flex;flex-wrap:wrap;gap:.7rem}
.row2>label{flex:1 1 12rem;min-width:0}
label{display:block;font-size:.9rem;font-weight:600}
input,select,textarea{width:100%;max-width:100%;padding:.45rem .5rem;border:1px solid #b9c4cf;border-radius:6px;font:inherit;background:#fff}
textarea{min-height:4rem}
button{background:#14324f;color:#fff;border:0;border-radius:6px;padding:.55rem 1rem;font:inherit;font-weight:600;cursor:pointer}
button.secondary{background:#5b6b7b}
button.danger{background:#8c2f2f}
.inline{display:inline}
.notice{border-radius:8px;padding:.7rem .9rem;margin-bottom:1rem;border:1px solid}
.notice.ok{background:#e8f6ec;border-color:#9ed3b0}
.notice.bad{background:#fdecec;border-color:#e8a7a7}
.notice.info{background:#eaf1f9;border-color:#a9c4e2}
ul.errors{margin:.4rem 0 0;padding-left:1.2rem}
.pill{display:inline-block;padding:.08rem .5rem;border-radius:999px;background:#e3e8ed;font-size:.8rem;font-weight:600}
.pill.ira{background:#f3e4cc}
.pill.locked{background:#dfe7f3}
.pill.wash{background:#f6e0e0}
.grid{display:grid;gap:.8rem;grid-template-columns:repeat(auto-fit,minmax(13rem,1fr))}
.figure{background:#fff;border:1px solid #d9e0e7;border-radius:10px;padding:.8rem}
.figure .label{font-size:.82rem;color:#5b6b7b;text-transform:uppercase;letter-spacing:.04em}
.figure .value{font-size:1.25rem;font-weight:700;font-variant-numeric:tabular-nums}
.linklist{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:.5rem}
.linklist li{border-bottom:1px solid #e3e8ed;padding-bottom:.5rem}
.yearlinks{display:flex;flex-wrap:wrap;gap:.5rem}
.yearlinks a{display:inline-block;padding:.3rem .7rem;border:1px solid #b9c4cf;border-radius:999px;background:#fff;text-decoration:none}
footer{max-width:1180px;margin:0 auto;padding:1rem;color:#5b6b7b;font-size:.85rem}
@media (max-width:480px){
  main{padding:.75rem}
  h1{font-size:1.25rem}
  table{font-size:.86rem}
}
`;

function layout(opts) {
  const title = opts.title || 'Lotbook';
  const user = opts.user || null;
  const nav = [];
  if (user) {
    nav.push('<a href="/">Households</a>');
    if (user.role === 'owner' || user.role === 'member' || user.role === 'viewer') {
      nav.push('<a href="/profile">Profile</a>');
    }
    nav.push(
      '<form method="post" action="/signout" class="inline">' +
        (opts.csrfField || '') +
        '<button type="submit" data-action="signout" class="secondary">Sign out</button></form>'
    );
  }
  return (
    '<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>' +
    esc(title) +
    '</title><style>' +
    STYLE +
    '</style></head><body>' +
    '<header class="top"><div class="bar"><a class="brand" href="/">Lotbook</a>' +
    (user
      ? '<nav><span>' + esc(user.full_name) + ' &middot; ' + esc(roleLabel(user.role)) + '</span>' + nav.join('') + '</nav>'
      : '') +
    '</div></header><main>' +
    (opts.content || '') +
    '</main><footer>Lotbook &mdash; tax-lot tracker</footer></body></html>'
  );
}

function roleLabel(role) {
  switch (role) {
    case 'owner':
      return 'Owner';
    case 'member':
      return 'Member';
    case 'viewer':
      return 'Viewer (read-only)';
    case 'advisor':
      return 'Advisor (read-only)';
    case 'preparer':
      return 'Tax preparer';
    default:
      return role;
  }
}

function notice(kind, text) {
  return '<div class="notice ' + kind + '">' + text + '</div>';
}

function money(cents) {
  const v = typeof cents === 'bigint' ? cents : BigInt(cents || 0);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const d = abs / 100n;
  const c = abs % 100n;
  let ds = d.toString();
  let out = '';
  while (ds.length > 3) {
    out = ',' + ds.slice(-3) + out;
    ds = ds.slice(0, -3);
  }
  return (neg ? '-$' : '$') + ds + out + '.' + c.toString().padStart(2, '0');
}

module.exports = { esc, attr, layout, notice, money, roleLabel, STYLE };
