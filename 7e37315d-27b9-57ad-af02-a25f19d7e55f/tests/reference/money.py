"""Verifier-side reading of the Seatwise money rules (instruction R9, R10.2).

Written from the instruction text alone, independently of the reference application, in exact
rational arithmetic (fractions.Fraction), never floats or Decimal. Every amount is whole cents.
"Half up" sends a value exactly halfway between two cents to the larger one. A split of cents gives
each part the floor of its exact share, then hands the leftover cents one each to the parts with the
largest exact remainders; equal remainders go to the earlier part, which is the order's seat order
(section code, row letter, seat number).
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from fractions import Fraction

SERVICE_FEE_PER_MILLE = 75          # R9: 7.5 % of a ticket's face price
TAX_PER_100K = 8875                 # R9: 8.875 %
MAX_TICKETS_PER_BUYER = 6

_HALF = Fraction(1, 2)


def _round_half_up(value: Fraction) -> int:
    """The nearest whole cent to a non-negative exact value; an exact half goes up."""
    return math.floor(value + _HALF)


def half_up(num: int, den: int) -> int:
    """num / den rounded to a whole cent, exact halves up (num >= 0, den > 0)."""
    if num < 0 or den <= 0:
        raise ValueError("half_up expects num >= 0 and den > 0")
    return _round_half_up(Fraction(num, den))


def service_fee(face: int) -> int:
    return _round_half_up(Fraction(face) * Fraction(SERVICE_FEE_PER_MILLE, 1000))


def allocate(total: int, weights: list[int]) -> list[int]:
    """Split `total` cents in proportion to `weights` by the largest-remainder rule."""
    weight = sum(weights)
    if total == 0 or weight == 0:
        return [0 for _ in weights]
    exact = [Fraction(total) * Fraction(x, weight) for x in weights]
    parts = [math.floor(share) for share in exact]
    leftover = total - sum(parts)
    ranked = sorted(range(len(weights)), key=lambda i: (parts[i] - exact[i], i))
    for i in ranked[:leftover]:
        parts[i] += 1
    return parts


@dataclass
class Code:
    code: str
    kind: str            # "percent" | "fixed"
    value: int           # percent 1..100, or cents
    min_subtotal: int = 0
    max_redemptions: int | None = None


@dataclass
class Line:
    key: str             # seat label, e.g. "ORCH-C-12"
    face: int
    discount: int = 0
    service: int = 0
    facility: int = 0
    tax: int = 0
    total: int = 0


@dataclass
class Quote:
    lines: list[Line]
    subtotal: int
    percent_discount: int
    fixed_discount: int
    discount: int
    service: int
    facility: int
    taxable: int
    tax: int
    total: int
    codes: list[str] = field(default_factory=list)


def _discounts(subtotal: int, codes) -> tuple[int, int, list[Code], list[Code]]:
    """R9: the percent code applies to the subtotal first, then the fixed code, never below zero."""
    percent = [c for c in codes if c.kind == "percent"]
    fixed = [c for c in codes if c.kind == "fixed"]
    off_percent = _round_half_up(Fraction(subtotal) * Fraction(percent[0].value, 100)) if percent else 0
    off_fixed = min(fixed[0].value, subtotal - off_percent) if fixed else 0
    return off_percent, off_fixed, percent, fixed


def quote(lines_in: list[tuple[str, int]], facility_fee: int, codes: list[Code] | tuple = ()) -> Quote:
    """lines_in: (seat label, face cents) in the order's seat order. codes: at most one percent and one fixed."""
    faces = [face for _, face in lines_in]
    subtotal = sum(faces)
    off_percent, off_fixed, percent, fixed = _discounts(subtotal, codes)
    discount = off_percent + off_fixed
    ticket_discounts = allocate(discount, faces)
    fees = [service_fee(face) for face in faces]
    taxable_parts = [face - off + fee for face, off, fee in zip(faces, ticket_discounts, fees)]
    taxable = sum(taxable_parts)
    tax = _round_half_up(Fraction(taxable) * Fraction(TAX_PER_100K, 100000))
    ticket_taxes = allocate(tax, taxable_parts)
    lines = [
        Line(key, face, off, fee, facility_fee, tx, face - off + fee + facility_fee + tx)
        for (key, face), off, fee, tx in zip(lines_in, ticket_discounts, fees, ticket_taxes)
    ]
    total = sum(line.total for line in lines)
    facility = facility_fee * len(lines)
    if total != subtotal - discount + sum(fees) + facility + tax:
        raise AssertionError("per-ticket totals do not add up to the order total")
    return Quote(lines, subtotal, off_percent, off_fixed, discount, sum(fees), facility, taxable, tax, total,
                 [c.code for c in [*percent, *fixed]])


def refund_amount(ticket_total: int, percent: int) -> int:
    return _round_half_up(Fraction(ticket_total) * Fraction(percent, 100))


# ---- seat ordering ----------------------------------------------------------------------------------
def seat_key(label: str) -> tuple:
    """'ORCH-C-12' -> ('ORCH', 'C', 12): section code, row letter, seat number compared as a number."""
    section, row, number = label.rsplit("-", 2)
    return (section, row, int(number))


def sort_seats(labels):
    return sorted(labels, key=seat_key)


# ---- wrong readings (used only by gen_ties.py to pick discriminating cases) -------------------------
def _approx_allocate(total: int, weights: list[int], mode: str) -> list[int]:
    """The largest-remainder split with shares in 28-digit Decimal ("decimal28") or binary floats ("float")."""
    import decimal
    weight = sum(weights)
    if mode == "decimal28":
        with decimal.localcontext() as context:
            context.prec = 28
            shares = [decimal.Decimal(total) * decimal.Decimal(x) / decimal.Decimal(weight) for x in weights]
            parts = [int(s.to_integral_value(rounding=decimal.ROUND_FLOOR)) for s in shares]
            remainders = [s - p for s, p in zip(shares, parts)]
    else:
        shares = [total * x / weight for x in weights]
        parts = [math.floor(s) for s in shares]
        remainders = [s - p for s, p in zip(shares, parts)]
    leftover = total - sum(parts)
    ranked = sorted(range(len(weights)), key=lambda i: (-remainders[i], i))
    for i in ranked[:max(0, leftover)]:
        parts[i] += 1
    return parts


def approx_quote(lines_in, facility_fee, codes, mode: str) -> list[int]:
    """Per-ticket totals when both splits use Decimal(28) or float shares (every rounding still half up)."""
    faces = [face for _, face in lines_in]
    off_percent, off_fixed, _, _ = _discounts(sum(faces), codes)
    ticket_discounts = _approx_allocate(off_percent + off_fixed, faces, mode)
    fees = [service_fee(face) for face in faces]
    taxable_parts = [face - off + fee for face, off, fee in zip(faces, ticket_discounts, fees)]
    tax = _round_half_up(Fraction(sum(taxable_parts)) * Fraction(TAX_PER_100K, 100000))
    ticket_taxes = _approx_allocate(tax, taxable_parts, mode)
    return [face - off + fee + facility_fee + tx
            for face, off, fee, tx in zip(faces, ticket_discounts, fees, ticket_taxes)]


def bankers_quote(lines_in, facility_fee, codes) -> list[int]:
    """Per-ticket totals when every half-up rounding is replaced by round-half-even (Python round())."""
    faces = [face for _, face in lines_in]
    subtotal = sum(faces)
    percent = [c for c in codes if c.kind == "percent"]
    fixed = [c for c in codes if c.kind == "fixed"]
    off_percent = round(Fraction(subtotal * percent[0].value, 100)) if percent else 0
    off_fixed = min(fixed[0].value, subtotal - off_percent) if fixed else 0
    ticket_discounts = allocate(off_percent + off_fixed, faces)
    fees = [round(Fraction(face * SERVICE_FEE_PER_MILLE, 1000)) for face in faces]
    taxable_parts = [face - off + fee for face, off, fee in zip(faces, ticket_discounts, fees)]
    tax = round(Fraction(sum(taxable_parts) * TAX_PER_100K, 100000))
    ticket_taxes = allocate(tax, taxable_parts)
    return [face - off + fee + facility_fee + tx
            for face, off, fee, tx in zip(faces, ticket_discounts, fees, ticket_taxes)]


if __name__ == "__main__":
    # The instruction's worked examples (R9 examples 1-4, R10 example 5).
    q = quote([("ORCH-C-11", 4000), ("ORCH-C-12", 2600)], 200)
    assert [ln.total for ln in q.lines] == [4882, 3243] and q.total == 8125, q
    q = quote([("BALC-A-3", 3000), ("BALC-A-4", 3000), ("ORCH-B-7", 5000)], 150, [Code("SPRING20", "percent", 20)])
    assert [ln.total for ln in q.lines] == [3008, 3008, 4913] and q.total == 10929, q
    q = quote([("BALC-A-3", 3000), ("BALC-A-4", 3000), ("ORCH-B-7", 5000)], 150,
              [Code("SPRING20", "percent", 20), Code("TAKE4", "fixed", 400)])
    assert [ln.total for ln in q.lines] == [2890, 2889, 4715] and q.total == 10494, q
    assert refund_amount(4715, 50) == 2358 and refund_amount(2890, 50) == 1445
    q = quote([("FLOOR-A-1", 2000)], 100, [Code("BIG", "fixed", 2500)])
    assert [(ln.discount, ln.service, ln.tax, ln.total) for ln in q.lines] == [(2000, 150, 13, 263)], q
    print("worked examples reproduce")
