"""Conservative, read-only evidence for one inventory anomaly.

Only fresh snapshot bodies count. The preview recognizes explicit labels, not
arbitrary site layouts or a model's guesses.
"""
from __future__ import annotations

import json
import re
from urllib.parse import urlsplit

from .browser_evidence import BLOCKED, ORDER, SNAPSHOT_TOOLS, SOURCE_HOSTS

_TRIG = re.compile(r"^\s*проверь\s+аномалию\s+заказа\b", re.I)
_ALLOWED = re.compile(r"(?:ANOMALIISC|BRAKSC)-\d+")
_SITES = {"сц дзержинский", "сц мк дзержинский кгт"}


def _norm(value: str) -> str:
    return " ".join(value.casefold().split())


def _field(body: str, *labels: str) -> str | None:
    values = re.findall(r"(?im)^\s*(?:" + "|".join(labels) + r")\s*:[ \t]*([^\r\n]+)$", body)
    values = {_norm(v) for v in values if v.strip()}
    return next(iter(values)) if len(values) == 1 else None


_ASGARD_HEADER = re.compile(r"(?im)^[ \t]*(?:RU[ \t]+)?Заказ[ \t]+(\d{8,20})[ \t]*$")
_CONTENTS = re.compile(r"(?im)^[ \t]*Состав заказа[ \t]*$")
_CONTENTS_END = re.compile(r"(?im)^[ \t]*Комментарии по заказу[ \t]*$")
_SKU = re.compile(r"(?im)^[ \t]*SSKU[ \t]*:[ \t]*(\d{4,25})(?:[ \t]+\+\d+)?[ \t]*$")
_MIXED_SEARCH = re.compile(r"(?im)^[ \t]*Комбинированный поиск[ \t]*$")
_DONE = re.compile(r"(?im)^[ \t]*(?:Переоткрыть|(?:Статус[ \t]*:[ \t]*)?Передан по маршруту)[ \t]*$")


def _asgard_products(body: str, order: str, *, preserve_title: bool = False) -> tuple[tuple[str, str], ...] | None:
    # Only the basket, not adjacent customer fields or comments.
    headings = list(_CONTENTS.finditer(body))
    if set(_ASGARD_HEADER.findall(body)) != {order} or len(headings) != 1:
        return None
    tail = body[headings[0].end():]
    end = _CONTENTS_END.search(tail)
    if not end:
        return None
    basket = tail[:end.start()]
    products = []
    start = 0
    for marker in _SKU.finditer(basket):
        lines = [line.strip() for line in basket[start:marker.start()].splitlines() if line.strip()]
        if not lines:
            return None
        title = lines[0]
        # Soft wraps may appear before a closing parenthesis in a variant.
        if title.count("(") > title.count(")") and len(lines) > 1 and ")" in lines[1]:
            title += " " + lines[1]
        if not 4 <= len(title) <= 360 or title.casefold().startswith(("ssku", "цена:", "категория:")):
            return None
        products.append((marker[1], " ".join(title.split()) if preserve_title else _norm(title)))
        start = marker.end()
    # Any visible but unidentified remaining row makes the basket incomplete.
    if basket[start:].strip() or not products or len({sku for sku, _ in products}) != len(products):
        return None
    return tuple(sorted(products))


def _tracker_table_orders(body: str) -> set[str]:
    found: set[str] = set()
    lines = body.splitlines()
    for index, line in enumerate(lines):
        if not _MIXED_SEARCH.fullmatch(line):
            continue
        rows = [value for value in lines[index + 1:] if value.strip()]
        if not rows:
            continue
        headers = [_norm(cell) for cell in rows[0].strip().split("\t")]
        if len(headers) < 2 or headers.count("идентификатор заказа") != 1:
            continue
        col = headers.index("идентификатор заказа")
        for row in rows[1:]:
            cells = row.strip().split("\t")
            if len(cells) != len(headers) or not ORDER.fullmatch(cells[col].strip()):
                break
            found.add(cells[col].strip())
    return found


class AnomalyEvidence:
    def __init__(self, request: str):
        self.enabled = bool(_TRIG.search(request))
        orders = set(ORDER.findall(request)) if self.enabled else set()
        self.order = next(iter(orders)) if len(orders) == 1 else None
        self.baskets: set[tuple[tuple[str, str], ...]] = set()
        self.closed: set[str] = set()
        self.lists: set[frozenset[str]] = set()
        self.cards: dict[str, set[tuple[str, str, str]]] = {}

    def observe(self, tool: str, output: str) -> None:
        if not self.order or tool not in SNAPSHOT_TOOLS:
            return
        try:
            snapshot = json.loads(output)
            if not isinstance(snapshot, dict) or snapshot.get("error") or snapshot.get("truncated") or snapshot.get("note"):
                return
            url = urlsplit(snapshot.get("url") or "")
            if url.scheme != "https" or url.username or url.password or url.port is not None:
                return
            body = snapshot.get("text")
            title = str(snapshot.get("title") or "")
            if (not isinstance(body, str) or BLOCKED.search(f"{title}\n{body}")
                    or re.fullmatch(r"\s*(?:Авторизация|Login|Sign in)\s*", title, re.I)):
                return
        except (ValueError, TypeError, AttributeError):
            return
        source = SOURCE_HOSTS.get(url.hostname)
        order = _field(body, "заказ", "номер заказа")
        variant = _field(body, "вариант", "вариант товара", "аромат")
        if source == "Asgard":
            products = _asgard_products(body, self.order)
            if products:
                self.baskets.add(products)
            elif not _ASGARD_HEADER.search(body) and re.search(r"(?im)^\s*Карточка заказа\s*$", body):
                if order == self.order and variant:
                    self.baskets.add((("", variant),))
        elif source == "Трекер":
            if url.path.rstrip("/") in {"/issues", "/search"} and re.search(r"(?im)^\s*Результаты поиска\s*$", body):
                total = _field(body, "всего", "найдено")
                keys = frozenset(re.findall(r"(?im)^\s*([A-Z][A-Z0-9]+-\d+)\s*$", body.upper()))
                if order == self.order and total and re.fullmatch(r"\d{1,3}", total) and len(keys) == int(total):
                    self.lists.add(keys)
                return
            key = url.path.strip("/")
            if not _ALLOWED.fullmatch(key):
                return
            # Production-like card text uses a standalone key and labelled
            # multi-line description, not the generic Identifier(s) field.
            if re.search(r"(?im)^[ \t]*" + re.escape(key) + r"[ \t]*$", body):
                description = re.split(r"(?im)^[ \t]*(?:Комментарии(?:[ \t]+\d+)?|Комбинированный поиск)[ \t]*$", body, maxsplit=1)[0]
                site = self._description_field(description, "Укажите СЦ, с которого вы обращаетесь")
                variant = self._description_field(description, "Наименование товара")
                if "tracker_order_table" in snapshot:
                    table = snapshot["tracker_order_table"]
                    orders = table.get("order_ids") if isinstance(table, dict) and table.get("version") == 1 else None
                    order = orders[0] if (isinstance(orders, list) and len(orders) == 1
                                          and isinstance(orders[0], str) and ORDER.fullmatch(orders[0])) else None
                else:
                    # Previews from an older extension may still carry explicit tab-separated headers.
                    orders = _tracker_table_orders(body)
                    order = next(iter(orders)) if len(orders) == 1 else None
                if _DONE.search(description):
                    self.closed.add(key)
            elif re.search(r"(?im)^\s*(?:Тикет|Карточка)\s*:?\s+" + re.escape(key) + r"\s*$", body):
                site = _field(body, "сц", "сортировочный центр", "склад")
            else:
                return
            if order and ORDER.fullmatch(order) and variant and site:
                self.cards.setdefault(key, set()).add((order, variant, site))

    @staticmethod
    def _description_field(body: str, label: str) -> str | None:
        values = re.findall(r"(?im)^[ \t]*" + re.escape(label) +
                            r":[ \t]*(?:\r?\n[ \t]*)?([^\r\n]+)$", body)
        distinct = {_norm(value) for value in values if value.strip()}
        return next(iter(distinct)) if len(distinct) == 1 else None

    def _unique_match(self) -> tuple[str | None, str | None, str | None]:
        """Return a verified ticket and variant, or a reason to stop."""
        if not self.order:
            return None, None, "Укажите один полный номер заказа."
        if len(self.baskets) != 1:
            return None, None, "Нет полного однозначного состава заказа в карточке Asgard."
        if len(self.lists) != 1:
            return None, None, "Нет полного однозначного списка результатов Трекера по этому заказу."
        basket = next(iter(self.baskets))
        titles = [title for _, title in basket]
        candidates = sorted(key for key in next(iter(self.lists)) if _ALLOWED.fullmatch(key))
        expected = {(self.order, title, site) for title in titles if titles.count(title) == 1 for site in _SITES}
        exact = [key for key in candidates if len(self.cards.get(key, ())) == 1 and self.cards[key] <= expected]
        if len(exact) > 1:
            return None, None, "Подходят несколько карточек: " + ", ".join(exact) + ". Ничего не выбираю."
        if any(len(self.cards.get(key, ())) != 1 for key in candidates):
            return None, None, "Не у всех подходящих результатов проверены детали карточек."
        if not exact:
            return None, None, "В прочитанных карточках нет точного совпадения заказа, варианта и СЦ."
        key = exact[0]
        if key in self.closed:
            return None, None, f"Совпадение найдено в уже закрытой карточке {key}. Повторных действий не предлагаю."
        _, variant, _ = next(iter(self.cards[key]))
        return key, variant, None

    def answer(self) -> str:
        key, variant, reason = self._unique_match()
        if reason is not None:
            return "Не подтверждено. " + reason
        return (f"Предлагаю «Аномалия»: [карточка {key}](https://st.yandex-team.ru/{key}). "
                f"Совпали номер заказа {self.order}, вариант «{variant}» и СЦ Дзержинский. Ничего не изменено.")

    def routing_draft(self, inventory_rows: list[dict], *, ticket_state: dict) -> dict | None:
        """Read-only plan. Inputs must come from fresh, verified source snapshots.

        Missing comments coverage, an unverified transition, or an already
        identified ticket blocks the plan. Never sends a comment or changes a ticket.
        """
        key, _, reason = self._unique_match()
        if reason is not None or not key or not self.order:
            return None
        if not isinstance(ticket_state, dict) or not isinstance(inventory_rows, list):
            return None
        if any(not isinstance(row, dict) for row in inventory_rows):
            return None
        if (ticket_state.get("key") != key
                or ticket_state.get("comments_complete") is not True
                or ticket_state.get("already_identified") is not False
                or ticket_state.get("status_verified") is not True
                or ticket_state.get("transition_label") != "Передан по маршруту"):
            return None
        matches = [row for row in inventory_rows if row.get("order_id") == self.order]
        if len(matches) != 1:
            return None
        cargo = matches[0].get("cargo_place")
        if (not isinstance(cargo, str) or not re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", cargo)
                or sum(row.get("cargo_place") == cargo for row in inventory_rows) != 1):
            return None
        return {
            "ticket": key,
            "comment": f"Опознан с помощью инвента. Грузоместо: {cargo}",
            "transition": "Передан по маршруту",
            "order_number": self.order,
            "read_only": True,
        }
