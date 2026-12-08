"""One exact inventory row and a read-only Asgard browser lookup."""
from urllib.parse import urlsplit

from .anomaly_evidence import _asgard_products
from .browser_evidence import BLOCKED
from .inventa_identification import build_identification_queue


def direct_order_preview(source, row_number, search_url, browser, *, confirmed_year=None):
    if row_number is None:
        raise ValueError("invalid_source_row")
    report, _, _ = _lookup_asgard(source, row_number, search_url, browser, confirmed_year=confirmed_year)
    return report


def _lookup_asgard(source, row_number, search_url, browser, *, confirmed_year=None, after_row=0):
    def done(report, row=None, products=()):
        return report, row, products
    if row_number is not None and (type(row_number) is not int or not 1 <= row_number <= 10001):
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
        return done({**base, "outcome": plan["summary"]["blocker"]})
    row = next((item for item in plan["queue"] if (
        item["source_row"] == row_number if row_number is not None
        else item["source_row"] > after_row and item["route"] == "direct"
    )), None)
    if row_number is None and row:
        base["source_row"] = row["source_row"]
    if not row or row.get("route") != "direct":
        return done({**base, "outcome": "no_more_direct_orders" if row_number is None else "not_a_ready_direct_order"})
    result = browser.run("lookup_direct_asgard", {"order": row["order_id"], "search_url": search_url})
    if not isinstance(result, dict):
        return done({**base, "outcome": "asgard_order_unconfirmed"}, row)
    error = result.get("error")
    if isinstance(error, str) and error in {"access_required", "login_required", "site_not_allowed",
                                            "asgard_search_form_unconfirmed", "asgard_results_unconfirmed",
                                            "asgard_navigation_unconfirmed", "extension_not_connected",
                                            "browser_timeout", "unknown_action",
                                            "asgard_shared_tab_required", "asgard_shared_tab_changed",
                                            "asgard_order_field_unconfirmed", "asgard_order_field_missing", "asgard_order_field_ambiguous", "asgard_search_section_unconfirmed",
                                            "asgard_search_filters_present", "asgard_search_control_ambiguous",
                                            "asgard_search_control_disabled", "asgard_search_control_unconfirmed",
                                            "asgard_search_fields_required",
                                            "asgard_search_state_changed", "asgard_order_unconfirmed"}:
        retained = error.startswith("asgard_") and result.get("asgard_tab_retained") is True
        return done({**base, "outcome": error, **({"asgard_tab_retained": True} if retained else {})}, row)
    body = result.get("text")
    if isinstance(body, str) and BLOCKED.search(body):
        return done({**base, "outcome": "access_required"}, row)
    try:
        card = urlsplit(result.get("url") or "")
        products = _asgard_products(body, row["order_id"], preserve_title=True) if (card.scheme, card.netloc) == (
            "https", "asgard.market.yandex-team.ru") and isinstance(body, str) and not result.get(
            "truncated") and not error and len(body) <= 6000 else None
    except (ValueError, TypeError, AttributeError):
        products = None
    if not products:
        return done({**base, "outcome": "asgard_order_unconfirmed"}, row)
    return done({**base, "outcome": "asgard_card_verified", "product_count": len(products)}, row, products)
