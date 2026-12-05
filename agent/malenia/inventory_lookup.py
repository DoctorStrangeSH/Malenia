"""One automated read-only direct-order check, independent of model answers."""
from __future__ import annotations

import json
from urllib.parse import urlsplit

from .anomaly_evidence import AnomalyEvidence, _ALLOWED, _SITES, _norm
from .direct_order_preview import _lookup_asgard

TRACKER_HOSTS = {"st.yandex-team.ru", "tracker.yandex-team.ru"}
TRACKER_PATHS = {"/issues", "/search"}
MAX_CANDIDATES = 5


def inventory_lookup(source, search_url, tracker_url, after_row, browser, *, confirmed_year=None):
    if type(after_row) is not int or not 0 <= after_row <= 10001:
        raise ValueError("invalid_source_row")
    if not isinstance(tracker_url, str) or not 1 <= len(tracker_url) <= 500:
        raise ValueError("invalid_tracker_search_url")
    url = urlsplit(tracker_url)
    if (url.scheme != "https" or url.netloc not in TRACKER_HOSTS or url.path.rstrip("/") not in TRACKER_PATHS
            or url.query or url.fragment):
        raise ValueError("invalid_tracker_search_url")
    preview, row, products = _lookup_asgard(source, None, search_url, browser,
                                            confirmed_year=confirmed_year, after_row=after_row)
    if not products:
        return preview
    order = row["order_id"]
    # Result is local to the authenticated desktop, not written to Sheets or passed to a model.
    base = {**preview, "products": [{"ssku": sku, "title": title} for sku, title in products]}
    result = browser.run("lookup_inventory_tracker", {"order": order, "search_url": tracker_url}, timeout=70)
    if not isinstance(result, dict):
        return {**base, "outcome": "tracker_unconfirmed"}
    error = result.get("error")
    if isinstance(error, str):
        known = {"tracker_search_form_unconfirmed", "tracker_results_unconfirmed", "tracker_candidate_limit",
                 "tracker_cards_incomplete", "access_required", "site_not_allowed", "login_required",
                 "extension_not_connected", "unknown_action", "browser_timeout", "tracker_navigation_unconfirmed"}
        return {**base, "outcome": error if error in known else "tracker_unconfirmed", "blocked_source": "tracker"}
    keys, cards, order_echo = result.get("keys"), result.get("cards"), result.get("order")
    if (order_echo != order or not isinstance(keys, list) or not isinstance(cards, list)
            or len(keys) > MAX_CANDIDATES or len(keys) != len(cards)
            or not all(isinstance(k, str) and _ALLOWED.fullmatch(k) for k in keys)
            or len(set(keys)) != len(keys)):
        return {**base, "outcome": "tracker_unconfirmed"}
    evidence = AnomalyEvidence(f"Проверь аномалию заказа {order}")
    for key, card in zip(keys, cards):
        if (not isinstance(card, dict) or card.get("url") != f"https://{url.netloc}/{key}"
                or not isinstance(card.get("tracker_order_table"), dict)
                or not isinstance(card.get("text"), str) or len(card["text"]) > 2000):
            return {**base, "outcome": "tracker_cards_incomplete"}
        evidence.observe("browser_read", json.dumps(card))
    if any(len(evidence.cards.get(key, ())) != 1 for key in keys):
        return {**base, "outcome": "tracker_cards_incomplete"}
    titles = [_norm(title) for _, title in products]
    matches = [(k, title) for k in keys for number, title, site in evidence.cards[k]
               if number == order and site in _SITES and title in titles]
    checked = {**base, "tracker_checked": True, "candidates_checked": len(keys)}
    if not matches:
        return {**checked, "outcome": "no_exact_match"}
    if len(matches) != 1 or titles.count(matches[0][1]) != 1:
        return {**checked, "outcome": "ambiguous_match"}
    key, title = matches[0]
    return {**checked, "outcome": "already_routed" if key in evidence.closed else "exact_match",
            "ticket_url": f"https://{url.netloc}/{key}", "matched_title": next(raw for _, raw in products if _norm(raw) == title)}
