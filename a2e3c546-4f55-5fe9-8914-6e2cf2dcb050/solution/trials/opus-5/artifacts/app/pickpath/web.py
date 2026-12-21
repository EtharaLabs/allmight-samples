"""HTTP plumbing: requests, responses, routing and the threaded server."""

from __future__ import annotations

import json
import logging
import re
import socketserver
import traceback
import urllib.parse
from http.server import BaseHTTPRequestHandler, HTTPServer

log = logging.getLogger("pickpath.web")

MAX_BODY = 2 * 1024 * 1024


class HttpError(Exception):
    def __init__(self, status, message="", body=None, content_type="text/html; charset=utf-8"):
        super().__init__(message or str(status))
        self.status = status
        self.message = message
        self.body = body
        self.content_type = content_type


class Response:
    def __init__(self, status=200, body=b"", content_type="text/html; charset=utf-8", headers=None):
        self.status = status
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.body = body
        self.content_type = content_type
        self.headers = list(headers or [])

    def add_header(self, name, value):
        self.headers.append((name, value))
        return self


def html(body, status=200, headers=None):
    return Response(status, body, "text/html; charset=utf-8", headers)


def text(body, status=200, content_type="text/plain; charset=utf-8"):
    return Response(status, body, content_type)


def csv_response(body, status=200, filename="export.csv"):
    resp = Response(status, body, "text/csv; charset=utf-8")
    resp.add_header("Content-Disposition", 'attachment; filename="%s"' % filename)
    return resp


def json_response(payload, status=200):
    return Response(
        status, json.dumps(payload, default=str), "application/json; charset=utf-8"
    )


def redirect(location, status=303):
    resp = Response(status, b"", "text/html; charset=utf-8")
    resp.add_header("Location", location)
    return resp


class Request:
    def __init__(self, method, path, query_string, headers, body, client):
        self.method = method
        self.path = path
        self.query_string = query_string
        self.headers = headers
        self.raw_body = body
        self.client = client
        self.query = urllib.parse.parse_qsl(query_string or "", keep_blank_values=True)
        self._form = None
        self._json = None
        self.user = None
        self.session = None
        self.csrf_secret = None
        self.via_api_key = False
        self.params = {}
        self.anon_csrf = None

    # -- query ------------------------------------------------------------

    def q(self, name, default=None):
        for k, v in self.query:
            if k == name:
                return v
        return default

    # -- form -------------------------------------------------------------

    @property
    def content_type(self):
        return (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()

    @property
    def form(self):
        if self._form is None:
            if self.content_type == "application/x-www-form-urlencoded":
                try:
                    body = self.raw_body.decode("utf-8")
                except UnicodeDecodeError:
                    body = self.raw_body.decode("latin-1")
                self._form = urllib.parse.parse_qsl(body, keep_blank_values=True)
            elif self.content_type == "multipart/form-data":
                self._form = _parse_multipart(self.headers.get("Content-Type", ""), self.raw_body)
            else:
                self._form = []
        return self._form

    def f(self, name, default=None):
        for k, v in self.form:
            if k == name:
                return v
        return default

    def f_all(self, name):
        return [v for k, v in self.form if k == name]

    def json_body(self):
        if self._json is None:
            try:
                self._json = json.loads(self.raw_body.decode("utf-8"))
            except Exception:
                self._json = False
        return self._json

    # -- cookies ----------------------------------------------------------

    def cookie(self, name):
        raw = self.headers.get("Cookie") or ""
        for part in raw.split(";"):
            k, _, v = part.strip().partition("=")
            if k == name:
                return urllib.parse.unquote(v)
        return None

    @property
    def is_api(self):
        return self.path.startswith("/api/")

    def wants_json(self):
        if self.is_api:
            return True
        accept = self.headers.get("Accept") or ""
        return "application/json" in accept and "text/html" not in accept


def _parse_multipart(content_type, body):
    m = re.search(r'boundary="?([^";]+)"?', content_type)
    if not m:
        return []
    boundary = ("--" + m.group(1)).encode("latin-1")
    out = []
    for part in body.split(boundary):
        if not part or part in (b"--\r\n", b"--", b"\r\n"):
            continue
        head, _, data = part.partition(b"\r\n\r\n")
        if not _:
            continue
        name = None
        for line in head.split(b"\r\n"):
            if line.lower().startswith(b"content-disposition:"):
                nm = re.search(rb'name="([^"]*)"', line)
                if nm:
                    name = nm.group(1).decode("utf-8", "replace")
        if name is None:
            continue
        if data.endswith(b"\r\n"):
            data = data[:-2]
        out.append((name, data.decode("utf-8", "replace")))
    return out


# --------------------------------------------------------------------------
# routing
# --------------------------------------------------------------------------


class Router:
    def __init__(self):
        self.routes = []

    def add(self, method, pattern, handler):
        parts = []
        for index, piece in enumerate(re.split(r"<(\w+)>", pattern)):
            if index % 2:
                parts.append("(?P<%s>[^/]+)" % piece)
            else:
                parts.append(re.escape(piece))
        regex = re.compile("^" + "".join(parts) + "$")
        self.routes.append((method, regex, handler))

    def get(self, pattern):
        def deco(fn):
            self.add("GET", pattern, fn)
            return fn

        return deco

    def post(self, pattern):
        def deco(fn):
            self.add("POST", pattern, fn)
            return fn

        return deco

    def both(self, pattern):
        def deco(fn):
            self.add("GET", pattern, fn)
            self.add("POST", pattern, fn)
            return fn

        return deco

    def resolve(self, method, path):
        allowed = set()
        for m, regex, handler in self.routes:
            match = regex.match(path)
            if match:
                if m == method or (method == "HEAD" and m == "GET"):
                    return handler, match.groupdict()
                allowed.add(m)
        if allowed:
            raise HttpError(405, "Method not allowed")
        return None, None


# --------------------------------------------------------------------------
# server
# --------------------------------------------------------------------------


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "pickpath"
    sys_version = ""
    application = None

    def log_message(self, fmt, *args):  # quieter default logging
        log.debug("%s - %s", self.address_string(), fmt % args)

    def _read_body(self):
        length = self.headers.get("Content-Length")
        if length:
            try:
                n = int(length)
            except ValueError:
                return b""
            if n > MAX_BODY:
                return b""
            return self.rfile.read(n)
        if (self.headers.get("Transfer-Encoding") or "").lower() == "chunked":
            chunks = []
            total = 0
            while True:
                line = self.rfile.readline(65536).strip()
                if not line:
                    break
                try:
                    size = int(line.split(b";")[0], 16)
                except ValueError:
                    break
                if size == 0:
                    self.rfile.readline(65536)
                    break
                total += size
                if total > MAX_BODY:
                    break
                chunks.append(self.rfile.read(size))
                self.rfile.readline(65536)
            return b"".join(chunks)
        return b""

    def _handle(self, method):
        try:
            parsed = urllib.parse.urlsplit(self.path)
            path = urllib.parse.unquote(parsed.path)
            body = self._read_body()
            request = Request(
                method, path, parsed.query, self.headers, body, self.client_address[0]
            )
            response = self.application(request)
        except Exception:
            log.error("unhandled error\n%s", traceback.format_exc())
            response = Response(500, b"<h1>Internal server error</h1>")
        try:
            self._send(response, head_only=(method == "HEAD"))
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True

    def _send(self, response, head_only=False):
        body = response.body or b""
        self.send_response(response.status)
        self.send_header("Content-Type", response.content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "same-origin")
        for name, value in response.headers:
            self.send_header(name, value)
        self.end_headers()
        if not head_only and body:
            self.wfile.write(body)

    def do_GET(self):
        self._handle("GET")

    def do_HEAD(self):
        self._handle("HEAD")

    def do_POST(self):
        self._handle("POST")

    def do_PUT(self):
        self._handle("PUT")

    def do_DELETE(self):
        self._handle("DELETE")

    def do_PATCH(self):
        self._handle("PATCH")

    def do_OPTIONS(self):
        self._handle("OPTIONS")


class ThreadedServer(socketserver.ThreadingMixIn, HTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 128


def serve(application, port, host="0.0.0.0"):
    handler = type("BoundHandler", (Handler,), {"application": staticmethod(application)})
    server = ThreadedServer((host, port), handler)
    log.info("listening on %s:%d", host, port)
    server.serve_forever(poll_interval=0.2)
