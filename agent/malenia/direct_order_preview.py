"""One exact inventory row and a read-only Asgard browser lookup."""
from urllib.parse import urlsplit

from .anomaly_evidence import _asgard_products
from .browser_evidence import BLOCKED
from .inventa_identification import build_identification_queue


def direct_order_preview(source, row_number, search_url, browser, *, confirmed_year=None):
    if type(row_number) is not int or not 1 <= row_number <= 10000:
        raise ValueError("invalid_source_row")
    if not isinstance(search_url, str) or not search_url or len(search_url) > 500:
        raise ValueError("invalid_asgard_search_url")
    url = urlsplit(search_url)
    if (url.scheme, url.netloc) != ("https", "asgard.market.yandex-team.ru") or url.query or url.fragment:
        raise ValueError("invalid_asgard_search_url")
    plan = build_identification_queue(source["values"], source["sheet_title"],
                                      explicit_tab=source.get("gid_selected") is True,
                                      confirmed_year=confirmed_year)
    base = {"source_row": row_number, "read_only": True, "tracker_checked": False}
    if plan["summary"]["blocker"]:
        return {**base, "outcome": plan["summary"]["blocker"]}
    row = next((item for item in plan["queue"] if item["source_row"] == row_number), None)
    if not row or row.get("route") != "direct":
        return {**base, "outcome": "not_a_ready_direct_order"}
    result = browser.run("lookup_direct_asgard", {"order": row["order_id"], "search_url": search_url})
    if not isinstance(result, dict):
        return {**base, "outcome": "asgard_order_unconfirmed"}
    error = result.get("error")
    if isinstance(error, str) and error in {"access_required", "login_required", "site_not_allowed",
                                            "asgard_search_form_unconfirmed", "asgard_results_unconfirmed",
                                            "asgard_navigation_unconfirmed", "extension_not_connected",
                                            "browser_timeout", "unknown_action"}:
        return {**base, "outcome": error}
    body = result.get("text")
    if isinstance(body, str) and BLOCKED.search(body):
        return {**base, "outcome": "access_required"}
    try:
        card = urlsplit(result.get("url") or "")
        products = _asgard_products(body, row["order_id"]) if (card.scheme, card.netloc) == (
            "https", "asgard.market.yandex-team.ru") and isinstance(body, str) and not result.get(
            "truncated") and not error and len(body) <= 6000 else None
    except (ValueError, TypeError, AttributeError):
        products = None
    if not products:
        return {**base, "outcome": "asgard_order_unconfirmed"}
    return {**base, "outcome": "asgard_card_verified", "product_count": len(products)}
