"""Read-only source intake for inventory identification. Does not browse or write."""
from __future__ import annotations

from collections import Counter
import re

from .inventa import _blank, _inventory_day_from_title, detect_header, header_matches

_ORDER_ROUTES = (
    ("direct", re.compile(r"[0-9]{8,20}")),
    ("lo", re.compile(r"LO-([0-9]{1,20})")),
    ("laas", re.compile(r"LAAS-([0-9]{1,20})")),
    ("return_box", re.compile(r"(?:VOZ|PVZ|FSN)(?:_[A-Z0-9]+){1,8}")),
)
_CARGO = re.compile(r"[A-Za-z0-9_.-]{1,128}")


def build_identification_queue(rows: list[list], title: str, *, explicit_tab: bool,
                               confirmed_year: int | None = None) -> dict:
    """Use only the selected sheet, preserve exact IDs, and never guess ambiguous rows."""
    empty = {"ready": 0, "review": 0, "routes": {}, "reasons": {}, "read_only": True}
    if confirmed_year is not None and (type(confirmed_year) is not int or not 1900 <= confirmed_year <= 2199):
        raise ValueError("invalid_inventory_year")
    if explicit_tab is not True:
        return {"summary": {**empty, "blocker": "select_tab"}, "queue": [], "review_rows": []}
    if not isinstance(rows, list) or len(rows) > 10000:
        raise ValueError("inventa_row_limit")
    header, columns = detect_header(rows)
    for name in ("order_id", "partner", "date"):
        if len(header_matches(rows[header], name)) > 1:
            return {"summary": {**empty, "blocker": "ambiguous_columns"}, "queue": [], "review_rows": []}
    data = rows[header + 1:]
    day = _inventory_day_from_title(title, data, columns.get("date"), confirmed_year=confirmed_year)
    if day is None:
        return {"summary": {**empty, "blocker": "unverified_date"}, "queue": [], "review_rows": []}

    def value(row, key):
        index = columns.get(key)
        return row[index] if index is not None and index < len(row) else None

    source = []
    for number, row in enumerate(data, header + 2):
        if all(_blank(cell) for cell in row):
            continue
        order = value(row, "order_id")
        # Preserve text as supplied; order numbers may also be exact, safely sized ints.
        raw = (order.strip() if isinstance(order, str) else
               str(order) if type(order) is int and 0 < order < 10**15 else "")
        cargo_value = value(row, "partner")
        cargo = cargo_value.strip() if isinstance(cargo_value, str) else ""
        source.append((number, raw, cargo))
    orders = Counter(order for _, order, _ in source if order)
    cargos = Counter(cargo for _, _, cargo in source if cargo)
    queue, review_rows = [], []
    routes, reasons = Counter(), Counter()
    for number, order, cargo in source:
        route, match = next(((name, match) for name, pattern in _ORDER_ROUTES
                             if (match := pattern.fullmatch(order))), (None, None))
        if not order:
            reason = "missing_exact_order"
        elif not route:
            reason = "unknown_order_format"
        elif orders[order] > 1:
            reason = "duplicate_order_id"
        elif (cargo and (not _CARGO.fullmatch(cargo) or cargos[cargo] > 1)) or (not cargo and route != "return_box"):
            reason = "missing_or_ambiguous_cargo"
        else:
            reason = None
        if reason:
            review_rows.append({"source_row": number, "reason": reason})
            reasons[reason] += 1
            continue
        search_key = match[1] if route in {"lo", "laas"} else order
        queue.append({"source_row": number, "order_id": order, "cargo_place": cargo or None,
                      "inventory_date": day, "route": route, "search_key": search_key})
        routes[route] += 1
    return {"summary": {**empty, "ready": len(queue), "review": len(review_rows),
                        "routes": dict(routes), "reasons": dict(reasons), "blocker": None,
                        "inventory_date": day},
            "queue": queue, "review_rows": review_rows}
