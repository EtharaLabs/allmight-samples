"""Page rendering: layout, CSS and small HTML helpers."""

from __future__ import annotations

from .util import esc, money

CSS = """
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:#f4f6f8;color:#16202b;line-height:1.55;
 font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;
 overflow-wrap:anywhere;word-break:break-word}
a{color:#15607a}
a:hover{color:#0d3f52}
img,svg,video,table{max-width:100%}
.wrap{max-width:72rem;margin:0 auto;padding:1rem;width:100%}
header.top{background:#16303f;color:#fff;padding:.6rem 0}
header.top .wrap{display:flex;flex-wrap:wrap;gap:.6rem;align-items:center;justify-content:space-between}
header.top a{color:#dcecf3;text-decoration:none}
header.top a:hover{text-decoration:underline}
.brand{font-weight:700;font-size:1.05rem;color:#fff!important}
nav.main{display:flex;flex-wrap:wrap;gap:.3rem .9rem;font-size:.92rem}
.whoami{font-size:.85rem;color:#b9d0dc;display:flex;flex-wrap:wrap;gap:.5rem;align-items:center}
.whoami form{display:inline}
h1{font-size:1.5rem;margin:.2rem 0 1rem}
h2{font-size:1.15rem;margin:1.4rem 0 .6rem}
h3{font-size:1rem;margin:1rem 0 .4rem}
.card{background:#fff;border:1px solid #e0e6ec;border-radius:.6rem;padding:1rem;margin:0 0 1rem}
.grid{display:grid;gap:1rem;grid-template-columns:repeat(auto-fit,minmax(16rem,1fr))}
dl.kv{display:grid;grid-template-columns:minmax(5rem,auto) minmax(0,1fr);gap:.25rem .8rem;margin:0}
dl.kv dt{color:#5a6773;font-size:.85rem;min-width:0}
dl.kv dd{margin:0;font-weight:600;min-width:0}
table{width:100%;border-collapse:collapse;font-size:.93rem}
th,td{text-align:left;padding:.45rem .5rem;border-bottom:1px solid #e6eaef;vertical-align:top}
th{font-size:.8rem;text-transform:uppercase;letter-spacing:.03em;color:#5a6773}
.tablewrap{overflow-x:auto}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}
form.stack{display:grid;gap:.7rem;max-width:34rem}
form.inline{display:flex;flex-wrap:wrap;gap:.5rem;align-items:flex-end}
label{display:block;font-size:.85rem;color:#44515e;font-weight:600;margin-bottom:.15rem}
input,select,textarea{width:100%;padding:.45rem .55rem;border:1px solid #c5cdd6;border-radius:.35rem;
 background:#fff;font:inherit;color:inherit;min-width:0}
textarea{min-height:5rem}
button{font:inherit;padding:.5rem .9rem;border-radius:.35rem;border:1px solid #16303f;
 background:#16303f;color:#fff;cursor:pointer;font-weight:600}
button:hover{background:#0f2531}
button.secondary{background:#fff;color:#16303f}
button.danger{background:#8a2020;border-color:#8a2020}
button.danger:hover{background:#6d1919}
.flash{padding:.7rem .9rem;border-radius:.5rem;margin:0 0 1rem;border:1px solid}
.flash.error{background:#fdecec;border-color:#e9b3b3;color:#7a1d1d}
.flash.ok{background:#e9f7ee;border-color:#a9dcbd;color:#1b5b35}
.flash.info{background:#eaf2f8;border-color:#b4cfe3;color:#1c4663}
ul.errors{margin:.3rem 0 0;padding-left:1.1rem}
.muted{color:#5a6773;font-size:.88rem}
.pill{display:inline-block;padding:.08rem .5rem;border-radius:1rem;font-size:.78rem;
 background:#e8eef3;color:#2b3b49;font-weight:600;white-space:nowrap}
.pill.good{background:#e0f2e7;color:#1b5b35}
.pill.warn{background:#fcf0dc;color:#7a4e11}
.pill.bad{background:#fbe4e4;color:#7a1d1d}
.row{display:flex;flex-wrap:wrap;gap:.5rem;align-items:center}
.lines>li{margin-bottom:.8rem}
.linebox{border:1px solid #e0e6ec;border-radius:.5rem;padding:.7rem;margin:0 0 .8rem;background:#fff}
.linebox h3{margin-top:0}
.counts{display:flex;flex-wrap:wrap;gap:.4rem .8rem;font-size:.88rem;margin:.3rem 0}
.counts span{background:#f0f3f6;border-radius:.3rem;padding:.1rem .45rem}
.stop{border:1px solid #e0e6ec;border-radius:.5rem;padding:.7rem;margin:0 0 .7rem;background:#fff}
.stop h3{margin:0 0 .35rem}
.task{border-top:1px dashed #dde3ea;padding:.5rem 0}
.key{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;background:#f0f3f6;padding:.3rem .5rem;
 border-radius:.35rem;display:inline-block;word-break:break-all}
footer.foot{padding:1.5rem 0;color:#6b7783;font-size:.82rem}
@media (max-width:640px){
  .wrap{padding:.75rem}
  h1{font-size:1.25rem}
  table.data thead{display:none}
  table.data,table.data tbody,table.data tr,table.data td{display:block;width:100%}
  table.data tr{border:1px solid #e0e6ec;border-radius:.5rem;margin:0 0 .6rem;background:#fff;
   padding:.35rem .6rem}
  table.data td{border:0;padding:.22rem 0;display:flex;flex-wrap:wrap;gap:.3rem .6rem;
   justify-content:space-between;align-items:baseline}
  table.data td::before{content:attr(data-label);font-weight:600;color:#5a6773;flex:0 0 auto}
  table.data td.num{text-align:right}
  table.data td input,table.data td select,table.data td textarea{flex:1 1 7rem;min-width:0}
  table.data td label{flex:0 0 auto;margin:0}
  form.stack{max-width:none}
  dl.kv{grid-template-columns:1fr}
  dl.kv dd{margin-bottom:.4rem}
}
"""

ROLE_NAV = {
    "buyer": [("/", "Home"), ("/orders", "Orders"), ("/orders/new", "New order"),
              ("/account/api-keys", "API keys")],
    "approver": [("/", "Home"), ("/orders", "Orders"), ("/orders/new", "New order"),
                 ("/account/api-keys", "API keys")],
    "picker": [("/", "Home"), ("/waves", "Waves")],
    "supervisor": [("/", "Home"), ("/orders", "Orders"), ("/waves", "Waves"),
                   ("/skus/new", "New SKU"), ("/receipts/new", "Receive stock"),
                   ("/reports/on-hand.csv", "On-hand CSV")],
    "finance": [("/", "Home"), ("/orders", "Orders"), ("/customers/new", "New customer"),
                ("/users/new", "New user"), ("/prices", "Prices"),
                ("/reports/on-hand.csv", "On-hand CSV")],
}


def layout(title, body, user=None, csrf=None, flashes=None):
    nav = ""
    whoami = ""
    if user is not None:
        links = ROLE_NAV.get(user["role"], [("/", "Home")])
        nav = "<nav class=\"main\">%s</nav>" % "".join(
            '<a href="%s">%s</a>' % (esc(href), esc(label)) for href, label in links
        )
        signout = ""
        if csrf:
            signout = (
                '<form method="post" action="/signout">%s'
                '<button data-action="signout" class="secondary">Sign out</button></form>'
                % csrf_input(csrf)
            )
        whoami = (
            '<div class="whoami"><a href="/profile">%s</a>'
            '<span class="pill">%s</span>%s</div>'
            % (esc(user["full_name"]), esc(user["role"]), signout)
        )
    flash_html = ""
    for kind, message in flashes or []:
        flash_html += '<div class="flash %s">%s</div>' % (esc(kind), message)
    return (
        "<!doctype html>\n"
        '<html lang="en"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width, initial-scale=1">'
        "<title>%s</title><style>%s</style></head><body>"
        '<header class="top"><div class="wrap">'
        '<a class="brand" href="/">Pickpath</a>%s%s</div></header>'
        '<main class="wrap"><h1>%s</h1>%s%s</main>'
        '<footer class="foot"><div class="wrap">Larder &amp; Line Provisions'
        " &middot; Secaucus DC</div></footer>"
        "</body></html>"
    ) % (esc(title), CSS, nav, whoami, esc(title), flash_html, body)


def csrf_input(token):
    return '<input type="hidden" data-csrf name="csrf_token" value="%s">' % esc(token)


def error_list(errors):
    if not errors:
        return ""
    items = "".join("<li>%s</li>" % esc(e) for e in errors)
    return '<div class="flash error"><ul class="errors">%s</ul></div>' % items


def field(label, name, value="", kind="text", **attrs):
    extra = "".join(' %s="%s"' % (k.replace("_", "-"), esc(v)) for k, v in attrs.items())
    return (
        '<div><label for="f-%s">%s</label>'
        '<input id="f-%s" type="%s" name="%s" value="%s"%s></div>'
    ) % (esc(name), esc(label), esc(name), esc(kind), esc(name), esc(value), extra)


def textarea(label, name, value="", **attrs):
    extra = "".join(' %s="%s"' % (k.replace("_", "-"), esc(v)) for k, v in attrs.items())
    return (
        '<div><label for="f-%s">%s</label>'
        '<textarea id="f-%s" name="%s"%s>%s</textarea></div>'
    ) % (esc(name), esc(label), esc(name), esc(name), extra, esc(value))


def select(label, name, options, value=""):
    opts = "".join(
        '<option value="%s"%s>%s</option>'
        % (esc(v), " selected" if str(v) == str(value) else "", esc(text))
        for v, text in options
    )
    return '<div><label for="f-%s">%s</label><select id="f-%s" name="%s">%s</select></div>' % (
        esc(name),
        esc(label),
        esc(name),
        esc(name),
        opts,
    )


def table(headers, rows, cls="data", empty="Nothing to show."):
    """`rows` are lists of already-escaped HTML cells (or (html, css_class))."""
    if not rows:
        return '<p class="muted">%s</p>' % esc(empty)
    head = "".join("<th%s>%s</th>" % (_cls(h), esc(_txt(h))) for h in headers)
    body = []
    for row in rows:
        cells = []
        for i, cell in enumerate(row):
            label = _txt(headers[i]) if i < len(headers) else ""
            cells.append(
                '<td data-label="%s"%s>%s</td>' % (esc(label), _cls(cell), _txt(cell))
            )
        body.append("<tr>%s</tr>" % "".join(cells))
    return (
        '<div class="tablewrap"><table class="%s"><thead><tr>%s</tr></thead>'
        "<tbody>%s</tbody></table></div>"
    ) % (esc(cls), head, "".join(body))


def _txt(cell):
    return cell[0] if isinstance(cell, tuple) else cell


def _cls(cell):
    if isinstance(cell, tuple) and len(cell) > 1 and cell[1]:
        return ' class="%s"' % esc(cell[1])
    return ""


def kv(pairs):
    items = "".join(
        "<dt>%s</dt><dd>%s</dd>" % (esc(k), v if isinstance(v, Safe) else esc(v))
        for k, v in pairs
    )
    return '<dl class="kv">%s</dl>' % items


class Safe(str):
    """Marks a string that is already valid, escaped HTML."""


def form(action, inner, button_label, action_name, method="post", csrf=None, cls="stack",
         confirm_note=None):
    note = '<p class="muted">%s</p>' % esc(confirm_note) if confirm_note else ""
    return (
        '<form method="%s" action="%s" class="%s">%s%s%s'
        '<div><button data-action="%s">%s</button></div></form>'
    ) % (
        esc(method),
        esc(action),
        esc(cls),
        csrf_input(csrf) if csrf else "",
        note,
        inner,
        esc(action_name),
        esc(button_label),
    )


def money_cell(cents):
    return (esc(money(cents)), "num")
