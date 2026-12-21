"""Who may do what (R1.2, R1.3) and request-level checks (R11.1)."""

from __future__ import annotations

import urllib.parse

from . import auth, ui
from .util import esc
from .web import HttpError, Response, json_response

STAFF = ("supervisor", "finance")
CUSTOMER_ROLES = ("buyer", "approver")


class Redirect(Exception):
    def __init__(self, location, status=303):
        super().__init__(location)
        self.location = location
        self.status = status


FLASH_MESSAGES = {
    "approved": ("ok", "The order has been approved and can now be paid."),
    "cancelled": ("ok", "The order has been cancelled."),
    "backorder_cancelled": ("ok",
                            "Those units have been cancelled and a refund is on its way."),
    "shipped": ("ok", "The order has shipped."),
    "picked": ("ok", "The pick has been confirmed."),
    "counted": ("ok", "The count has been recorded."),
    "received": ("ok", "The return has been received and credited."),
    "inspected": ("ok", "The inspection has been recorded."),
    "deactivated": ("ok", "The user has been deactivated."),
    "saved": ("ok", "Your changes have been saved."),
    "added": ("ok", "The price has been added."),
    "created": ("ok", "It has been created."),
}


def flashes(request, extra=None):
    """Messages carried over a redirect-after-post, as query flags."""
    out = list(extra or [])
    for key, _ in request.query:
        if key in FLASH_MESSAGES:
            out.append(FLASH_MESSAGES[key])
    if request.q("checkout") == "cancelled":
        out.append(("info", "The card payment was cancelled. The order has not been paid."))
    return out


def csrf_for(request):
    if request.csrf_secret:
        return auth.csrf_token(request.csrf_secret)
    return request.anon_csrf


def error_response(request, status, title, detail=""):
    if request.wants_json():
        return json_response({"errors": [detail or title]}, status)
    body = '<div class="card"><p>%s</p><p><a href="/">Back to the home page</a></p></div>' % esc(
        detail or title
    )
    return Response(
        status,
        ui.layout(title, body, request.user, csrf_for(request) if request.user else None),
        "text/html; charset=utf-8",
    )


def require_user(request):
    if request.user is None:
        if request.is_api or request.via_api_key:
            raise HttpError(401, "Authentication required")
        target = request.path
        if request.query_string:
            target += "?" + request.query_string
        raise Redirect("/signin?next=" + urllib.parse.quote(target, safe=""))
    return request.user


def require_role(request, *roles):
    user = require_user(request)
    if user["role"] not in roles:
        raise HttpError(403, "Your role may not do that.")
    return user


def require_customer_user(request):
    return require_role(request, "buyer", "approver")


def same_company(user, customer_id):
    return user["customer_id"] is not None and int(user["customer_id"]) == int(customer_id)


def may_see_order(user, order_customer_id):
    if user["role"] in STAFF:
        return True
    if user["role"] in CUSTOMER_ROLES:
        return same_company(user, order_customer_id)
    return False


def require_order_visibility(user, order_customer_id, noun="order"):
    """R1.3: a role that may not see orders at all is refused with 403; a
    company user asking after another company's record is told it is not
    there, and is shown none of it."""
    if user["role"] not in STAFF and user["role"] not in CUSTOMER_ROLES:
        raise HttpError(403, "Your role may not see %ss." % noun)
    if not may_see_order(user, order_customer_id):
        raise HttpError(404, "There is no such %s." % noun)


def check_csrf(request):
    """Only a signed-in browser session is protected; the API uses its bearer
    key and the webhook its signature (R11.1)."""
    if request.via_api_key or request.csrf_secret is None:
        return
    if request.path.startswith("/webhooks/") or request.path.startswith("/api/"):
        return
    supplied = request.f("csrf_token")
    if supplied is None:
        for key, value in request.form:
            if key.lower() in ("csrf", "_csrf", "authenticity_token", "csrf_token"):
                supplied = value
                break
    if supplied is None:
        supplied = request.headers.get("X-CSRF-Token")
    if not auth.csrf_ok(request.csrf_secret, supplied):
        raise HttpError(403, "This form has expired. Please reload the page and try again.")
