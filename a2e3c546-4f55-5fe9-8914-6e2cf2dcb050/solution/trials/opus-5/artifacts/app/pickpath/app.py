"""The WSGI-ish application entry point: authentication, dispatch, errors."""

from __future__ import annotations

import logging
import secrets
import traceback

from . import auth, db, guards
from .routes import router
from .web import HttpError, Response, json_response, redirect

log = logging.getLogger("pickpath.app")

# Importing the view modules registers their routes.
from . import views_auth  # noqa: E402,F401
from . import views_admin  # noqa: E402,F401
from . import views_orders  # noqa: E402,F401
from . import views_warehouse  # noqa: E402,F401
from . import views_reports  # noqa: E402,F401


def _authenticate(request):
    request.anon_csrf = secrets.token_hex(16)
    header = request.headers.get("Authorization") or ""
    if header.lower().startswith("bearer "):
        key = header[7:].strip()
        user = auth.api_key_user(key)
        request.via_api_key = True
        if user is None:
            raise HttpError(401, "Unknown or revoked API key")
        request.user = user
        return
    token = request.cookie(auth.SESSION_COOKIE)
    if token:
        session, secret = auth.load_session(token)
        if session is not None:
            request.user = session
            request.session = session
            request.csrf_secret = secret
            request.anon_csrf = auth.csrf_token(secret)


def application(request):
    if request.path == "/healthz":
        return _healthz(request)
    try:
        _authenticate(request)
        handler, params = router.resolve(request.method, request.path)
        if handler is None:
            raise HttpError(404, "There is no page at %s." % request.path)
        request.params = params or {}
        if request.method == "POST":
            guards.check_csrf(request)
        response = handler(request)
        if response is None:
            raise HttpError(500, "The page produced no response.")
        return response
    except guards.Redirect as exc:
        return redirect(exc.location, exc.status)
    except HttpError as exc:
        return _http_error(request, exc)
    except Exception:
        log.error("unhandled error for %s %s\n%s", request.method, request.path,
                  traceback.format_exc())
        return _http_error(request, HttpError(500, "Something went wrong."))


def _http_error(request, exc):
    if exc.body is not None:
        return Response(exc.status, exc.body, exc.content_type)
    titles = {
        400: "Bad request",
        401: "Sign-in required",
        403: "Not allowed",
        404: "Not found",
        405: "Method not allowed",
        409: "Conflict",
        422: "Could not be saved",
        500: "Something went wrong",
    }
    title = titles.get(exc.status, "Error")
    if request.wants_json() or request.via_api_key:
        return json_response({"errors": [exc.message or title]}, exc.status)
    return guards.error_response(request, exc.status, title, exc.message or title)


def _healthz(request):
    try:
        ok = db.ping(timeout=3.0)
    except Exception:
        ok = False
    if ok:
        return Response(200, b"ok", "text/plain; charset=utf-8")
    return Response(503, b"database unavailable", "text/plain; charset=utf-8")
