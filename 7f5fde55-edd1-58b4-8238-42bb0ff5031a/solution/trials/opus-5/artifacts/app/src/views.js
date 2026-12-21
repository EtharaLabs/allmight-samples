'use strict';
const { html, raw, htmlToString } = require('./util');

const CSS = `
*,*::before,*::after{box-sizing:border-box}
:root{
  --bg:#f5f7f9; --card:#ffffff; --ink:#15232e; --muted:#5a6b78; --line:#d9e1e8;
  --brand:#0f5c6b; --brand-ink:#ffffff; --accent:#0d7a8a; --ok:#1a6b45; --warn:#8a5a00;
  --bad:#9a2a2a; --chip:#eef3f6;
}
html,body{margin:0;padding:0;max-width:100%;overflow-x:hidden}
body{background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;-webkit-text-size-adjust:100%}
a{color:var(--accent)}
img,svg,table{max-width:100%}
.wrap{max-width:70rem;margin:0 auto;padding:1rem}
header.top{background:var(--brand);color:var(--brand-ink)}
header.top .wrap{display:flex;flex-wrap:wrap;gap:.5rem 1rem;align-items:center;padding:.65rem 1rem}
header.top a{color:var(--brand-ink);text-decoration:none}
.brand{font-weight:700;letter-spacing:.01em;margin-right:auto;font-size:1.05rem}
nav.main{display:flex;flex-wrap:wrap;gap:.25rem .9rem;align-items:center}
nav.main a{padding:.2rem 0;border-bottom:2px solid transparent;font-size:.95rem}
nav.main a:hover{border-bottom-color:rgba(255,255,255,.6)}
.whoami{font-size:.85rem;opacity:.9}
h1{font-size:1.5rem;margin:.2rem 0 1rem}
h2{font-size:1.15rem;margin:1.4rem 0 .6rem}
h3{font-size:1rem;margin:1rem 0 .4rem}
p{margin:.5rem 0}
.card{background:var(--card);border:1px solid var(--line);border-radius:.8rem;padding:1rem;margin:0 0 1rem}
.card h2:first-child,.card h3:first-child{margin-top:0}
.muted{color:var(--muted)}
.small{font-size:.86rem}
.row{display:flex;flex-wrap:wrap;gap:.75rem;align-items:flex-end}
.row>*{min-width:0}
.field{display:flex;flex-direction:column;gap:.25rem;margin:0 0 .75rem;min-width:0}
.field label{font-size:.85rem;font-weight:600;color:var(--muted)}
input,select,textarea{font:inherit;color:inherit;background:#fff;border:1px solid var(--line);border-radius:.45rem;padding:.5rem .6rem;width:100%;max-width:100%}
textarea{min-height:7rem;resize:vertical}
button,.btn{font:inherit;font-weight:600;background:var(--brand);color:#fff;border:1px solid transparent;border-radius:.45rem;padding:.5rem .9rem;cursor:pointer;text-decoration:none;display:inline-block}
button:hover{background:var(--accent)}
button.secondary{background:#fff;color:var(--brand);border-color:var(--line)}
button.danger{background:var(--bad)}
button.link{background:none;color:var(--accent);border:none;padding:0;text-decoration:underline}
.inline{display:inline}
.msg{border-radius:.6rem;padding:.7rem .9rem;margin:0 0 1rem;border:1px solid}
.msg.ok{background:#e9f6ef;border-color:#b6ddc8;color:var(--ok)}
.msg.err{background:#fdecec;border-color:#f0c2c2;color:var(--bad)}
.msg.info{background:#eaf3f7;border-color:#bcd8e4;color:#17556b}
.list{display:flex;flex-direction:column;gap:.6rem}
.item{border:1px solid var(--line);border-radius:.6rem;padding:.7rem .85rem;background:#fff;display:flex;flex-wrap:wrap;gap:.3rem 1rem;align-items:baseline}
.item .when{font-weight:700}
.item .grow{flex:1 1 12rem;min-width:0}
.chip{display:inline-block;background:var(--chip);border-radius:999px;padding:.1rem .55rem;font-size:.78rem;font-weight:600;color:#2b4250;white-space:nowrap}
.chip.ok{background:#e0f1e7;color:var(--ok)}
.chip.warn{background:#fdf0da;color:var(--warn)}
.chip.bad{background:#fbe4e4;color:var(--bad)}
.slots{display:grid;grid-template-columns:repeat(auto-fill,minmax(7.5rem,1fr));gap:.5rem}
.slots form{margin:0}
.slots button{width:100%}
.kv{display:grid;grid-template-columns:minmax(8rem,auto) 1fr;gap:.35rem .9rem;margin:.5rem 0}
.kv dt{color:var(--muted);font-size:.88rem}
.kv dd{margin:0;overflow-wrap:anywhere}
table{border-collapse:collapse;width:100%;font-size:.92rem}
th,td{text-align:left;padding:.45rem .5rem;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--muted);font-size:.8rem;text-transform:uppercase;letter-spacing:.03em}
.tablewrap{overflow-x:auto;max-width:100%}
.actions{display:flex;flex-wrap:wrap;gap:.5rem;margin-top:.8rem}
.actions form{margin:0}
footer.foot{color:var(--muted);font-size:.82rem;padding:1rem;text-align:center}
code{background:#eef2f5;padding:.1rem .3rem;border-radius:.25rem;overflow-wrap:anywhere}
.break{overflow-wrap:anywhere}
@media (max-width:30rem){
  .wrap{padding:.75rem}
  h1{font-size:1.25rem}
  .kv{grid-template-columns:1fr;gap:.1rem .5rem}
  .kv dt{margin-top:.4rem}
  .item{flex-direction:column;align-items:flex-start;gap:.2rem}
}
`;

function navFor(user, clinician) {
  const links = [];
  if (!user) {
    links.push(['/signin', 'Sign in'], ['/register', 'Register']);
    return links;
  }
  links.push(['/', 'Home']);
  if (user.role === 'patient') {
    links.push(['/appointments', 'My appointments'], ['/book', 'Find a time'], ['/waitlist', 'Waitlist']);
  }
  if (user.role === 'clinician') {
    links.push(['/clinician/day', 'My day']);
    if (clinician) links.push([`/clinicians/${clinician.id}/schedule`, 'My schedule']);
  }
  if (user.role === 'front_desk' || user.role === 'manager' || user.role === 'admin') {
    links.push(['/desk/day', 'Day sheet'], ['/desk/book', 'Book for a patient'], ['/desk/reminders', 'Reminders']);
  }
  if (user.role === 'admin') links.push(['/admin', 'Admin']);
  links.push(['/profile', 'Profile']);
  return links;
}

function layout(ctx, { title, body, heading }) {
  const user = ctx.user;
  const links = navFor(user, ctx.clinician);
  const nav = links.map(([href, label]) => html`<a href="${href}">${label}</a>`);
  const signout = user ? html`
    <form method="post" action="/signout" class="inline">
      ${csrfField(ctx)}
      <button type="submit" data-action="signout" class="secondary">Sign out</button>
    </form>` : raw('');
  const who = user ? html`<span class="whoami">${user.full_name} &middot; ${user.role.replace('_', ' ')}</span>` : raw('');
  return html`<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} &middot; Harborview Physio</title>
<link rel="stylesheet" href="/static/app.css">
</head><body>
<header class="top"><div class="wrap">
  <a class="brand" href="/">Harborview Physio</a>
  <nav class="main">${nav}</nav>
  ${who}
  ${signout}
</div></header>
<main class="wrap">
${heading === null ? raw('') : html`<h1>${heading || title}</h1>`}
${body}
</main>
<footer class="foot">Harborview Physio &middot; booking</footer>
</body></html>`;
}

function csrfField(ctx) {
  return html`<input type="hidden" name="csrf_token" value="${ctx.csrf || ''}" data-csrf>`;
}

function msg(kind, text) {
  if (!text) return raw('');
  return html`<div class="msg ${kind}">${text}</div>`;
}

/** Render a full page. */
function page(ctx, status, opts) {
  ctx.html(status, htmlToString(layout(ctx, opts)));
}

module.exports = { CSS, layout, csrfField, msg, page, navFor };
