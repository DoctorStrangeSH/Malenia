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


class AnomalyEvidence:
    def __init__(self, request: str):
        self.enabled = bool(_TRIG.search(request))
        orders = set(ORDER.findall(request)) if self.enabled else set()
        self.order = next(iter(orders)) if len(orders) == 1 else None
        self.variants: set[str] = set()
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
        if source == "Asgard" and re.search(r"(?im)^\s*Карточка заказа\s*$", body):
            if order == self.order and variant:
                self.variants.add(variant)
        elif source == "Трекер":
            if url.path.rstrip("/") in {"/issues", "/search"} and re.search(r"(?im)^\s*Результаты поиска\s*$", body):
                total = _field(body, "всего", "найдено")
                keys = frozenset(re.findall(r"(?im)^\s*([A-Z][A-Z0-9]+-\d+)\s*$", body.upper()))
                if order == self.order and total and re.fullmatch(r"\d{1,3}", total) and len(keys) == int(total):
                    self.lists.add(keys)
                return
            key = url.path.strip("/")
            site = _field(body, "сц", "сортировочный центр", "склад")
            if (_ALLOWED.fullmatch(key) and re.search(r"(?im)^\s*(?:Тикет|Карточка)\s*:?\s+" + re.escape(key) + r"\s*$", body)
                    and order and ORDER.fullmatch(order) and variant and site):
                self.cards.setdefault(key, set()).add((order, variant, site))

    def answer(self) -> str:
        intro = "Не подтверждено. "
        if not self.order:
            return intro + "Укажите один полный номер заказа."
        if len(self.variants) != 1:
            return intro + "Нет однозначного варианта товара в карточке Asgard."
        if len(self.lists) != 1:
            return intro + "Нет полного однозначного списка результатов Трекера по этому заказу."
        variant = next(iter(self.variants))
        candidates = sorted(key for key in next(iter(self.lists)) if _ALLOWED.fullmatch(key))
        expected = {(self.order, variant, site) for site in _SITES}
        exact = [key for key in candidates if len(self.cards.get(key, ())) == 1 and self.cards[key] <= expected]
        if len(exact) > 1:
            return intro + "Подходят несколько карточек: " + ", ".join(exact) + ". Ничего не выбираю."
        if any(len(self.cards.get(key, ())) != 1 for key in candidates):
            return intro + "Не у всех подходящих результатов проверены детали карточек."
        if not exact:
            return intro + "В прочитанных карточках нет точного совпадения заказа, варианта и СЦ."
        key = exact[0]
        return (f"Предлагаю «Аномалия»: [карточка {key}](https://st.yandex-team.ru/{key}). "
                f"Совпали номер заказа {self.order}, вариант «{variant}» и СЦ Дзержинский. Ничего не изменено.")
