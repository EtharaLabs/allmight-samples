"""Small helpers: money, rounding, validation, escaping, time."""

from __future__ import annotations

import datetime as _dt
import html as _html
import re
from decimal import Decimal, ROUND_HALF_UP

CENT = Decimal("1")


def round_half_up(value) -> int:
    """Round a Decimal/int to the nearest whole number, halves going up."""
    if isinstance(value, int):
        return value
    if not isinstance(value, Decimal):
        value = Decimal(str(value))
    return int(value.quantize(CENT, rounding=ROUND_HALF_UP))


def money(cents) -> str:
    """Format whole cents as $1,234.56 (negatives as -$1,234.56)."""
    if cents is None:
        return ""
    cents = int(cents)
    sign = "-" if cents < 0 else ""
    cents = abs(cents)
    return "%s$%s.%02d" % (sign, format(cents // 100, ",d"), cents % 100)


def esc(value) -> str:
    """Escape for HTML text and double-quoted attributes."""
    if value is None:
        return ""
    return _html.escape(str(value), quote=True).replace("'", "&#x27;")


def ceil_div(a: int, b: int) -> int:
    return -(-a // b)


# --------------------------------------------------------------------------
# text validation
# --------------------------------------------------------------------------

_CONTROL = re.compile(r"[\x00-\x1f\x7f]")
_CONTROL_NO_BREAK = re.compile(r"[\x00-\x09\x0b\x0c\x0e-\x1f\x7f]")


def has_control(s: str, allow_breaks: bool = False) -> bool:
    if allow_breaks:
        return bool(_CONTROL_NO_BREAK.search(s))
    return bool(_CONTROL.search(s))


def valid_display_name(s):
    if s is None:
        return False
    if not (1 <= len(s) <= 100):
        return False
    return not has_control(s)


def norm_email(s):
    return (s or "").strip().lower()


def norm_code(s):
    return (s or "").strip().upper()


def norm_lot(s):
    return (s or "").strip()


def lot_key(s):
    return (s or "").strip().lower()


SKU_CODE_RE = re.compile(r"^[A-Z0-9][A-Z0-9-]{0,23}$")


def valid_sku_code(code):
    return bool(code) and bool(SKU_CODE_RE.match(code))


def parse_int(value, lo=None, hi=None):
    """Strict integer parse. Returns None when not a plain integer in range."""
    if value is None:
        return None
    if isinstance(value, int) and not isinstance(value, bool):
        n = value
    else:
        s = str(value).strip()
        if not re.match(r"^[+-]?\d+$", s):
            return None
        try:
            n = int(s)
        except ValueError:
            return None
    if lo is not None and n < lo:
        return None
    if hi is not None and n > hi:
        return None
    return n


DATE_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})$")


def parse_date(value):
    if value is None:
        return None
    if isinstance(value, _dt.date) and not isinstance(value, _dt.datetime):
        return value
    m = DATE_RE.match(str(value).strip())
    if not m:
        return None
    try:
        return _dt.date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
    except ValueError:
        return None


COST_RE = re.compile(r"^\d{1,8}(\.\d{1,4})?$")


def parse_unit_cost(value):
    """US dollars per unit, > 0, at most 4 decimal places."""
    if value is None:
        return None
    s = str(value).strip()
    if s.startswith("+"):
        s = s[1:]
    if not COST_RE.match(s):
        return None
    d = Decimal(s)
    if d <= 0:
        return None
    return d.quantize(Decimal("0.0001"))


RFC3339_RE = re.compile(
    r"^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(\.\d+)?"
    r"(?:[Zz]|([+-])(\d{2}):(\d{2}))$"
)


def parse_rfc3339(value):
    """Parse an RFC 3339 instant that carries Z or an explicit offset."""
    if value is None:
        return None
    m = RFC3339_RE.match(str(value).strip())
    if not m:
        return None
    y, mo, d, hh, mi, ss = (int(m.group(i)) for i in range(1, 7))
    micro = 0
    if m.group(7):
        micro = int((m.group(7)[1:] + "000000")[:6])
    if m.group(8):
        sign = 1 if m.group(8) == "+" else -1
        off = _dt.timezone(sign * _dt.timedelta(hours=int(m.group(9)), minutes=int(m.group(10))))
    else:
        off = _dt.timezone.utc
    try:
        return _dt.datetime(y, mo, d, hh, mi, ss, micro, tzinfo=off)
    except ValueError:
        return None


def iso_utc(dt: _dt.datetime) -> str:
    if dt is None:
        return ""
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=_dt.timezone.utc)
    return dt.astimezone(_dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


# --------------------------------------------------------------------------
# CSV
# --------------------------------------------------------------------------

_RISKY = ("=", "+", "-", "@", "\t", "\r")


def csv_text(value) -> str:
    """A text field: spreadsheet-safe, then quoted if needed."""
    s = "" if value is None else str(value)
    if s[:1] in _RISKY:
        s = "'" + s
    return _csv_quote(s)


def csv_plain(value) -> str:
    """A field written as-is (numbers, dates, enums)."""
    s = "" if value is None else str(value)
    return _csv_quote(s)


def _csv_quote(s: str) -> str:
    if any(c in s for c in (',', '"', "\r", "\n")):
        return '"' + s.replace('"', '""') + '"'
    return s


def csv_row(fields) -> str:
    return ",".join(fields) + "\r\n"


# --------------------------------------------------------------------------
# misc
# --------------------------------------------------------------------------


def safe_next(path):
    """R2.7: only same-site absolute paths are followed after sign-in."""
    if not path:
        return None
    if not isinstance(path, str):
        return None
    if "\\" in path:
        return None
    if ":" in path.split("/")[0]:
        return None
    if not path.startswith("/"):
        return None
    if path.startswith("//"):
        return None
    return path
