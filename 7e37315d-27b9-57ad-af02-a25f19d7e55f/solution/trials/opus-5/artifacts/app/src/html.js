'use strict';

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' };

/** Escape for both element text and double-quoted attribute values. */
function esc(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[&<>"'`]/g, (c) => ESCAPES[c]);
}

class Raw {
  constructor(value) {
    this.value = value;
  }
  toString() {
    return this.value;
  }
}

function raw(value) {
  return new Raw(value === null || value === undefined ? '' : String(value));
}

function render(part) {
  if (part === null || part === undefined || part === false) return '';
  if (part instanceof Raw) return part.value;
  if (Array.isArray(part)) return part.map(render).join('');
  return esc(part);
}

/** Tagged template that escapes every interpolation unless it is raw(). */
function html(strings, ...values) {
  let out = strings[0];
  for (let i = 0; i < values.length; i++) {
    out += render(values[i]) + strings[i + 1];
  }
  return new Raw(out);
}

/** Attribute helper: attrs({id: 'x', hidden: false}) -> ` id="x"` */
function attrs(map) {
  let out = '';
  for (const [k, v] of Object.entries(map || {})) {
    if (v === false || v === null || v === undefined) continue;
    if (v === true) out += ` ${k}`;
    else out += ` ${k}="${esc(v)}"`;
  }
  return new Raw(out);
}

const STYLES = `
:root{
  --bg:#f6f5f2;--panel:#fff;--ink:#1b1b1f;--muted:#5d5f68;--line:#dcdbd6;
  --accent:#8a3324;--accent-ink:#fff;--ok:#1f6b45;--warn:#8a6d1f;--bad:#9b2226;
  --radius:10px;
}
*{box-sizing:border-box}
html,body{margin:0;padding:0}
body{background:var(--bg);color:var(--ink);font:16px/1.5 "Iowan Old Style",Georgia,"Times New Roman",serif;
  -webkit-text-size-adjust:100%;overflow-wrap:anywhere}
a{color:var(--accent)}
header.site{background:#20201f;color:#f4f2ec;padding:.6rem 0}
header.site .wrap{display:flex;flex-wrap:wrap;gap:.6rem 1rem;align-items:center;justify-content:space-between}
header.site a{color:#f4f2ec;text-decoration:none}
header.site nav{display:flex;flex-wrap:wrap;gap:.9rem;align-items:center;font-size:.95rem}
.brand{font-weight:700;letter-spacing:.04em;font-size:1.1rem}
.wrap{max-width:72rem;margin:0 auto;padding:0 1rem;width:100%}
main.wrap{padding-top:1.4rem;padding-bottom:3rem}
h1,h2,h3{line-height:1.2;margin:0 0 .5rem}
h1{font-size:1.7rem}h2{font-size:1.25rem;margin-top:1.6rem}h3{font-size:1.05rem}
p{margin:.5rem 0}
.muted{color:var(--muted)}
.small{font-size:.875rem}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:var(--radius);padding:1rem;margin:1rem 0}
.grid{display:grid;gap:1rem}
@media(min-width:48rem){.grid.two{grid-template-columns:1fr 1fr}.grid.three{grid-template-columns:repeat(3,1fr)}}
label{display:block;margin:.7rem 0 .2rem;font-weight:600;font-size:.95rem}
input[type=text],input[type=email],input[type=password],input[type=number],
input[type=datetime-local],select,textarea{
  width:100%;max-width:100%;padding:.5rem;border:1px solid var(--line);border-radius:6px;
  font:inherit;background:#fff;color:inherit}
textarea{min-height:7rem}
button,.btn{font:inherit;padding:.5rem .9rem;border-radius:6px;border:1px solid var(--accent);
  background:var(--accent);color:var(--accent-ink);cursor:pointer;text-decoration:none;display:inline-block}
button.secondary,.btn.secondary{background:#fff;color:var(--accent)}
button.danger{background:var(--bad);border-color:var(--bad)}
button:disabled{opacity:.5;cursor:not-allowed}
.inline{display:inline}
.flash{padding:.7rem 1rem;border-radius:var(--radius);margin:1rem 0;border:1px solid}
.flash.error{background:#fdecea;border-color:#f2b8b5;color:#6b1a16}
.flash.ok{background:#e7f4ec;border-color:#b6ddc6;color:#14532d}
.flash.info{background:#eef2fb;border-color:#c3cfe8;color:#1f3362}
table{border-collapse:collapse;width:100%;font-size:.93rem}
th,td{text-align:left;padding:.4rem .5rem;border-bottom:1px solid var(--line);vertical-align:top}
th{font-size:.8rem;text-transform:uppercase;letter-spacing:.05em;color:var(--muted)}
.tablewrap{overflow-x:auto;max-width:100%}
.tag{display:inline-block;padding:.05rem .45rem;border-radius:99px;font-size:.78rem;border:1px solid var(--line);background:#f1efe9}
.tag.valid{background:#e7f4ec;border-color:#b6ddc6}
.tag.refunded,.tag.cancelled,.tag.expired{background:#fdecea;border-color:#f2b8b5}
.tag.refund_pending,.tag.pending{background:#fdf5e3;border-color:#e8d6a3}
.tag.paid{background:#e7f4ec;border-color:#b6ddc6}
.seatmap{margin:.5rem 0}
.seatrow{display:flex;flex-wrap:wrap;gap:.25rem;align-items:center;margin:.25rem 0}
.rowlabel{width:1.6rem;font-weight:700;font-size:.8rem;color:var(--muted)}
.seat{position:relative;display:inline-flex;align-items:center;justify-content:center;
  min-width:2.35rem;height:2rem;padding:0 .2rem;border-radius:5px;border:1px solid var(--line);
  font-size:.72rem;background:#fff;cursor:pointer;user-select:none}
.seat input{position:absolute;opacity:0;width:100%;height:100%;margin:0;cursor:pointer}
.seat.available{background:#eaf5ee;border-color:#8cc3a3}
.seat.available:has(input:checked){background:var(--accent);color:#fff;border-color:var(--accent)}
.seat.held{background:#fdf5e3;border-color:#e0c783;color:#7a6418;cursor:default}
.seat.sold{background:#eceae4;border-color:#cdc9bf;color:#8a867c;cursor:default}
.seat.waitlist{background:#eef2fb;border-color:#b9c6e4;color:#33467c;cursor:default}
.seat.acc{box-shadow:inset 0 -3px 0 #2c5fa8}
.legend{display:flex;flex-wrap:wrap;gap:.6rem;font-size:.82rem;margin:.5rem 0}
.legend span{display:inline-flex;align-items:center;gap:.3rem}
.swatch{width:1rem;height:1rem;border-radius:4px;border:1px solid var(--line);display:inline-block}
dl.breakdown{display:grid;grid-template-columns:1fr auto;gap:.2rem .8rem;margin:.5rem 0}
dl.breakdown dt{color:var(--muted)}
dl.breakdown dd{margin:0;text-align:right;font-variant-numeric:tabular-nums}
dl.breakdown .total{font-weight:700;color:var(--ink)}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(7.5rem,1fr));gap:.6rem}
.stat{background:#fff;border:1px solid var(--line);border-radius:var(--radius);padding:.6rem .7rem}
.stat .k{font-size:.72rem;text-transform:uppercase;letter-spacing:.05em;color:var(--muted)}
.stat .v{font-size:1.25rem;font-weight:700;font-variant-numeric:tabular-nums}
code,.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.85em;
  background:#f1efe9;padding:.05rem .3rem;border-radius:4px}
.qr{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.8rem;
  background:#20201f;color:#f4f2ec;padding:.7rem;border-radius:8px;word-break:break-all}
ul.plain{list-style:none;padding:0;margin:.5rem 0}
ul.plain li{padding:.4rem 0;border-bottom:1px solid var(--line)}
.row{display:flex;flex-wrap:wrap;gap:.6rem;align-items:center}
.spread{display:flex;flex-wrap:wrap;gap:.6rem;align-items:baseline;justify-content:space-between}
fieldset{border:1px solid var(--line);border-radius:var(--radius);margin:1rem 0;min-width:0}
legend{font-weight:700;padding:0 .4rem}
.checkline{display:flex;gap:.5rem;align-items:flex-start;margin:.5rem 0}
.checkline input{width:auto;margin-top:.3rem}
.checkline label{margin:0;font-weight:400}
@media(max-width:30rem){
  h1{font-size:1.35rem}
  .panel{padding:.75rem}
  .seat{min-width:2.1rem;font-size:.66rem}
}
`;

function layout({ title, body, user, flash, extraHead }) {
  const flashes = (flash || []).map((f) => html`<div class="flash ${f.kind || 'info'}" role="status">${f.text}</div>`);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title ? title + ' · Seatwise' : 'Seatwise')}</title>
<style>${STYLES}</style>${extraHead ? render(extraHead) : ''}
</head><body>
<header class="site"><div class="wrap">
  <a class="brand" href="/">Seatwise</a>
  <nav>
    <a href="/">Events</a>
    ${user ? `<a href="/tickets">My tickets</a><a href="/orgs/new">Organizations</a>
      <span class="small">${esc(user.full_name)}</span>
      <form method="post" action="/signout" class="inline">
        <input type="hidden" data-csrf name="csrf_token" value="${esc(user.csrfToken || '')}">
        <button data-action="signout" class="secondary">Sign out</button>
      </form>`
      : `<a href="/signin">Sign in</a><a href="/signup">Create account</a>`}
  </nav>
</div></header>
<main class="wrap">
${render(flashes)}
${render(body)}
</main>
</body></html>`;
}

module.exports = { esc, html, raw, attrs, render, layout, Raw };
