"""Sign-in, sign-out, password links, profile and the home page (R2)."""

from __future__ import annotations

import urllib.parse

from . import auth, db, guards, mail, ui
from .config import get as get_config
from .routes import router
from .util import esc, norm_email, safe_next, valid_display_name
from .web import HttpError, Response, redirect

RESET_MESSAGE = (
    "If that address belongs to an account, a link to set a password is on its way."
)


def _page(request, title, body, status=200, flashes=None):
    return Response(
        status,
        ui.layout(title, body, request.user, guards.csrf_for(request), flashes),
        "text/html; charset=utf-8",
    )


def _set_session_cookie(response, token):
    response.add_header(
        "Set-Cookie",
        "%s=%s; Path=/; HttpOnly; SameSite=Lax" % (auth.SESSION_COOKIE, token),
    )
    return response


# --------------------------------------------------------------------------
# home
# --------------------------------------------------------------------------


@router.get("/")
def home(request):
    user = guards.require_user(request)
    role = user["role"]
    cards = []
    if role in ("buyer", "approver"):
        company = db.query_one("select name from customers where id = $1", [user["customer_id"]])
        rows = db.query(
            "select id, number, status, ship_date, total_cents from orders"
            " where customer_id = $1 order by id desc limit 8",
            [user["customer_id"]],
        )
        items = "".join(
            '<li><a href="/orders/%d">%s</a> &middot; %s</li>'
            % (int(r["id"]), esc(r["number"]), esc(r["status"]))
            for r in rows
        )
        cards.append(
            '<div class="card"><h2>%s</h2><p class="muted">Your company\'s latest orders.</p>'
            "<ul>%s</ul><p><a href=\"/orders\">All orders</a> &middot; "
            '<a href="/orders/new">Place a new order</a></p></div>'
            % (esc(company["name"] if company else "Your company"), items or "<li>None yet.</li>")
        )
    if role == "picker":
        cards.append(
            '<div class="card"><h2>Zone %s</h2>'
            '<p>Your picking waves are on the <a href="/waves">waves page</a>.</p></div>'
            % esc(user["zone"] or "")
        )
    if role == "supervisor":
        cards.append(
            '<div class="card"><h2>Warehouse</h2><p>'
            '<a href="/waves">Waves</a> &middot; <a href="/receipts/new">Receive stock</a>'
            ' &middot; <a href="/skus/new">Add a SKU</a> &middot; <a href="/orders">Orders</a>'
            '</p><p><a href="/reports/on-hand.csv">On-hand report (CSV)</a></p></div>'
        )
    if role == "finance":
        cards.append(
            '<div class="card"><h2>Finance</h2><p>'
            '<a href="/customers/new">New customer</a> &middot; <a href="/users/new">New user</a>'
            ' &middot; <a href="/prices">Prices</a> &middot; <a href="/orders">Orders</a></p>'
            '<p><a href="/orders/export.csv">Order export (CSV)</a> &middot; '
            '<a href="/reports/on-hand.csv">On-hand (CSV)</a> &middot; '
            '<a href="/reports/valuation.csv?as_of=%s">Valuation (CSV)</a></p></div>'
            % esc(db.now_utc().strftime("%Y-%m-%dT%H:%M:%SZ"))
        )
    body = '<div class="grid">%s</div>' % "".join(cards)
    return _page(request, "Welcome, %s" % user["full_name"], body)


# --------------------------------------------------------------------------
# sign in / out
# --------------------------------------------------------------------------


def _signin_form(request, email="", errors=None, next_path=None):
    token = guards.csrf_for(request)
    action = "/signin"
    if next_path:
        action += "?next=" + urllib.parse.quote(next_path, safe="")
    inner = (
        ui.field("Email address", "email", email, kind="email", autocomplete="username")
        + ui.field("Password", "password", "", kind="password",
                   autocomplete="current-password")
    )
    body = (
        '<div class="card">%s%s<p class="muted">'
        'Forgotten or never set a password? <a href="/password-reset">Set one here</a>.'
        "</p></div>"
    ) % (
        ui.error_list(errors),
        ui.form(action, inner, "Sign in", "signin", csrf=token),
    )
    return body


@router.both("/signin")
def signin(request):
    next_path = safe_next(request.q("next"))
    if request.method == "GET":
        return _page(request, "Sign in", _signin_form(request, next_path=next_path))
    email = request.f("email", "") or ""
    password = request.f("password", "") or ""
    user = auth.check_credentials(email, password)
    if user is None:
        return _page(
            request,
            "Sign in",
            _signin_form(request, email, ["Those sign-in details were not recognised."],
                         next_path),
            status=401,
        )
    with db.tx() as conn:
        token = auth.start_session(conn, user["id"])
    response = redirect(next_path or "/")
    return _set_session_cookie(response, token)


@router.post("/signout")
def signout(request):
    token = request.cookie(auth.SESSION_COOKIE)
    auth.end_session(token)
    response = redirect("/signin")
    response.add_header(
        "Set-Cookie",
        "%s=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0" % auth.SESSION_COOKIE,
    )
    return response


# --------------------------------------------------------------------------
# password reset
# --------------------------------------------------------------------------


@router.both("/password-reset")
def password_reset(request):
    if request.method == "GET":
        inner = ui.field("Email address", "email", "", kind="email")
        body = (
            '<div class="card"><p>Enter your email address and we will send you a link'
            " to set a new password.</p>%s</div>"
        ) % ui.form("/password-reset", inner, "Send the link", "request-reset",
                    csrf=guards.csrf_for(request))
        return _page(request, "Set or reset your password", body)

    email = norm_email(request.f("email", ""))
    cfg = get_config()
    if email:
        with db.tx() as conn:
            user = auth.find_active_user_by_email(conn, email)
            if user is not None:
                token = auth.create_reset_token(conn, user["id"], cfg.reset_link_ttl_seconds)
                link = cfg.url("/password-reset/" + urllib.parse.quote(token, safe=""))
                body = (
                    "Hello %s,\n\n"
                    "Use this link to set a password for your Pickpath account:\n\n%s\n\n"
                    "The link can be used once and expires in %d seconds.\n"
                    % (user["full_name"], link, cfg.reset_link_ttl_seconds)
                )
                mail.enqueue(
                    conn, user["full_name"], user["email"], "Set your Pickpath password", body
                )
        mail.wake()
    body = '<div class="card"><p>%s</p><p><a href="/signin">Back to sign in</a></p></div>' % esc(
        RESET_MESSAGE
    )
    return _page(request, "Check your email", body)


@router.both("/password-reset/<token>")
def password_reset_token(request):
    token = request.params["token"]
    if request.method == "GET":
        with db.connection() as conn:
            row = auth.lookup_reset_token(conn, token)
        state = auth.reset_token_state(row)
        if state == "unknown":
            raise HttpError(404, "That password link does not exist.")
        if state != "ok":
            body = (
                '<div class="card"><p>This link is no longer valid. It may have been used'
                " already, replaced by a newer one, or expired.</p>"
                '<p><a href="/password-reset">Ask for a new link</a></p></div>'
            )
            return _page(request, "Link no longer valid", body)
        inner = ui.field("New password", "password", "", kind="password",
                         autocomplete="new-password")
        body = (
            '<div class="card"><p class="muted">Pick a password of at least 10 characters.'
            "</p>%s</div>"
        ) % ui.form(
            "/password-reset/" + urllib.parse.quote(token, safe=""),
            inner,
            "Set the password",
            "set-password",
            csrf=guards.csrf_for(request),
        )
        return _page(request, "Set a new password", body)

    password = request.f("password", "") or ""
    with db.tx() as conn:
        row = auth.lookup_reset_token(conn, token, for_update=True)
        state = auth.reset_token_state(row)
        if state == "unknown":
            raise HttpError(404, "That password link does not exist.")
        if state != "ok":
            body = (
                '<div class="card"><p>This link is no longer valid.</p>'
                '<p><a href="/password-reset">Ask for a new link</a></p></div>'
            )
            return _page(request, "Link no longer valid", body, status=400)
        if len(password) < auth.MIN_PASSWORD_LENGTH:
            inner = ui.field("New password", "password", "", kind="password")
            body = '<div class="card">%s%s</div>' % (
                ui.error_list(["A password must be at least 10 characters long."]),
                ui.form(
                    "/password-reset/" + urllib.parse.quote(token, safe=""),
                    inner,
                    "Set the password",
                    "set-password",
                    csrf=guards.csrf_for(request),
                ),
            )
            return _page(request, "Set a new password", body, status=422)
        auth.set_password(conn, row["user_id"], password)
        conn.execute("update reset_tokens set used_at = now() where id = $1", [row["id"]])
    body = (
        '<div class="card"><p>Your password is set. '
        '<a href="/signin">Sign in</a>.</p></div>'
    )
    return _page(request, "Password set", body)


# --------------------------------------------------------------------------
# profile
# --------------------------------------------------------------------------


@router.both("/profile")
def profile(request):
    user = guards.require_user(request)
    errors = []
    status = 200
    name = user["full_name"]
    if request.method == "POST":
        candidate = request.f("full_name")
        if candidate is None or not valid_display_name(candidate):
            errors.append(
                "A display name must be 1 to 100 characters and contain no control characters."
            )
            status = 422
        else:
            with db.tx() as conn:
                conn.execute(
                    "update users set full_name = $2 where id = $1", [user["id"], candidate]
                )
            return redirect("/profile?saved=1")
    inner = ui.field("Display name", "full_name", name, maxlength="100")
    flashes = guards.flashes(request)
    body = '<div class="card">%s%s%s</div>' % (
        ui.error_list(errors),
        ui.kv([("Email", user["email"]), ("Role", user["role"])]),
        ui.form("/profile", inner, "Save", "save-profile", csrf=guards.csrf_for(request)),
    )
    return Response(
        status,
        ui.layout("Your profile", body, request.user, guards.csrf_for(request), flashes),
        "text/html; charset=utf-8",
    )
