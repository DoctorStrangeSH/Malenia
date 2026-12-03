"""Require fresh browser evidence for direct checks in the supported work systems."""
from __future__ import annotations

import json
import re
from urllib.parse import urlsplit

SOURCE_NAMES = {
    "Asgard": r"\b(?:asgard\w*|асгард\w*)\b",
    "DataLens": r"\b(?:data\s*lens|даталенс\w*)\b",
    "Трекер": r"\b(?:tracker\w*|трекер\w*)\b",
}
SOURCE_HOSTS = {
    "asgard.market.yandex-team.ru": "Asgard",
    "datalens.yandex-team.ru": "DataLens",
    "st.yandex-team.ru": "Трекер",
    "tracker.yandex-team.ru": "Трекер",
}
SNAPSHOT_TOOLS = {"browser_open", "browser_read", "browser_type", "browser_click", "browser_back"}
CHECK = re.compile(r"\b(?:проверь\w*|проверка|сверь\w*|сверка|найди\w*|посмотри\w*|покажи\w*|прочитай\w*|открой\w*|почитай\w*)\b|\bbrowser_(?:open|read)\b", re.I)
ORDER = re.compile(r"(?<!\w)\d{8,20}(?!\w)")
TICKET = re.compile(r"\b(?:ANOMALIISC|BRAKSC)-\d+\b", re.I)
BLOCKED = re.compile(r"доступ запрещ[её]н|нет доступа к (?:странице|ресурсу)|войдите в аккаунт|sign in to continue|access denied", re.I)


class BrowserEvidence:
    def __init__(self, request: str):
        self.required: dict[str, set[str]] = {}
        self.seen: dict[str, set[str]] = {}
        # Explanations, drafts, and tab-discovery are not assertions about live page data.
        if (not CHECK.search(request) or re.match(r"\s*(?:как\b|что такое\b|напиши инструкцию\b)", request, re.I)
                or re.search(r"\b(?:тест на вымышленных|спис(?:ок|ка|ке) подключ[её]нных вкладок)\b", request, re.I)):
            return
        orders = set(ORDER.findall(request))
        tickets = {m.upper() for m in TICKET.findall(request)}
        for source, pattern in SOURCE_NAMES.items():
            if re.search(pattern, request, re.I) or (source == "Трекер" and tickets):
                self.required[source] = (tickets or orders) if source == "Трекер" else orders

    def observe(self, tool: str, output: str) -> None:
        if not self.required or tool not in SNAPSHOT_TOOLS:
            return
        try:
            result = json.loads(output)
            if not isinstance(result, dict) or result.get("error"):
                return
            url = urlsplit(result.get("url") or "")
            source = SOURCE_HOSTS.get(url.hostname) if url.scheme == "https" else None
        except (ValueError, TypeError, AttributeError):
            return
        body = result.get("text")
        title = result.get("title")
        if source not in self.required or not isinstance(body, str) or not body.strip():
            return
        if BLOCKED.search(f"{title or ''}\n{body}") or re.fullmatch(r"\s*(?:Авторизация|Login|Sign in)\s*", str(title or ""), re.I):
            return
        # An ID in the address bar or a value typed in a search field is not evidence.
        # Browser snapshots contain body text separately from interactive element values.
        refs = {r.upper() for r in TICKET.findall(body)} | set(ORDER.findall(body))
        self.seen.setdefault(source, set()).update(refs)

    def unverified(self) -> list[str]:
        return [source for source, refs in self.required.items()
                if source not in self.seen or not refs.issubset(self.seen[source])]
