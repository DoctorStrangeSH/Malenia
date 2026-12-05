import unittest
from unittest.mock import Mock, call

from malenia.inventory_lookup import inventory_lookup
from test_direct_order_preview import CARD, ORDER, SEARCH, SOURCE


TRACKER = "https://st.yandex-team.ru/search"


def ticket(key, *, title="Тестовый товар", order=ORDER, site="СЦ Дзержинский", closed=False):
    return {"url": f"https://st.yandex-team.ru/{key}",
            "text": f"{key}\nУкажите СЦ, с которого вы обращаетесь:\n{site}\nНаименование товара:\n{title}"
                    + ("\nПереоткрыть" if closed else ""),
            "tracker_order_table": {"version": 1, "order_ids": [order]}}


class InventoryLookupTests(unittest.TestCase):
    def run_lookup(self, *cards, asgard=CARD, tracker=None, after=0):
        exact = {"keys": [c["url"].rsplit("/", 1)[-1] for c in cards], "cards": list(cards), "order": ORDER}
        self.browser = Mock()
        self.browser.run.side_effect = [asgard, tracker if tracker is not None else exact]
        return inventory_lookup(SOURCE, SEARCH, TRACKER, after, self.browser)

    def test_selects_first_ready_number_and_matches_title_not_cargo_barcode(self):
        actual = self.run_lookup(ticket("ANOMALIISC-901"),
                                 ticket("BRAKSC-902", title="Тестовый товар (другой аромат)"))
        self.assertEqual(self.browser.run.call_args_list, [
            call("lookup_direct_asgard", {"order": ORDER, "search_url": SEARCH}),
            call("lookup_inventory_tracker", {"order": ORDER, "search_url": TRACKER}, timeout=70)])
        self.assertEqual(actual["outcome"], "exact_match")
        self.assertEqual(actual["source_row"], 2)
        self.assertEqual(actual["products"], [{"ssku": "70001", "title": "Тестовый товар"}])
        self.assertEqual(actual["candidates_checked"], 2)
        self.assertTrue(actual["read_only"])
        self.assertNotIn(ORDER, str(actual))

    def test_denial_stops_and_never_asks_tracker_or_uses_other_routes(self):
        self.assertEqual(self.run_lookup(asgard={"error": "access_required"})["outcome"], "access_required")
        self.assertEqual(self.browser.run.call_count, 1)
        self.assertEqual(self.run_lookup(after=2)["outcome"], "no_more_direct_orders")
        self.browser.run.assert_not_called()

    def test_ambiguity_and_closed_match(self):
        self.assertEqual(self.run_lookup(ticket("ANOMALIISC-901"), ticket("BRAKSC-902"))["outcome"], "ambiguous_match")
        self.assertEqual(self.run_lookup(ticket("ANOMALIISC-901", closed=True))["outcome"], "already_routed")
        repeated = CARD["text"].replace("Комментарии по заказу", "Тестовый товар\nSSKU: 70002\nКомментарии по заказу")
        self.assertEqual(self.run_lookup(ticket("ANOMALIISC-901"), asgard={**CARD, "text": repeated})["outcome"], "ambiguous_match")

    def test_wrong_order_site_variant_and_zero_candidates_are_not_matches(self):
        for cards in ([], [ticket("ANOMALIISC-901", order="00070000042")],
                      [ticket("ANOMALIISC-901", site="Другой СЦ")],
                      [ticket("ANOMALIISC-901", title="Тестовый товар (другой вариант)")]):
            with self.subTest(cards=cards):
                report = self.run_lookup(*cards)
                self.assertEqual(report["outcome"], "no_exact_match")
                self.assertTrue(report["tracker_checked"])
                self.assertNotIn("ticket_url", report)

    def test_partial_or_misdirected_evidence_is_not_a_negative_result(self):
        report = self.run_lookup(tracker={"error": "tracker_cards_incomplete"})
        self.assertEqual(report["outcome"], "tracker_cards_incomplete")
        self.assertFalse(report["tracker_checked"])
        card = ticket("ANOMALIISC-901")
        card["tracker_order_table"]["order_ids"] = [ORDER, "00070000042"]
        self.assertEqual(self.run_lookup(card)["outcome"], "tracker_cards_incomplete")
        self.assertEqual(self.run_lookup(tracker={"order": "00070000042", "keys": [], "cards": []})["outcome"], "tracker_unconfirmed")


class LookupHttpTests(unittest.TestCase):
    def test_requires_shared_search_pages_and_never_uses_write_connector(self):
        import json
        import tempfile
        import threading
        from pathlib import Path
        from urllib.error import HTTPError
        from urllib.request import Request, urlopen

        from malenia.assistant_api import AssistantServices
        from malenia.resources import ResourceManager
        from malenia.server import MaleniaHTTPServer, make_handler
        from malenia.store import TaskStore

        with tempfile.TemporaryDirectory() as tmp:
            store = TaskStore(Path(tmp) / "store.db")
            services = AssistantServices(store)
            services.browser = Mock()
            services.browser.run.side_effect = [CARD, {
                "order": ORDER, "keys": ["ANOMALIISC-901"], "cards": [ticket("ANOMALIISC-901")]}]
            sheets = Mock()
            sheets.read_active_sheet.return_value = SOURCE
            handler = make_handler(store, "fixture", ResourceManager(), google_sheets=sheets, services=services)
            with MaleniaHTTPServer(("127.0.0.1", 0), handler) as server:
                thread = threading.Thread(target=server.serve_forever, daemon=True)
                thread.start()
                url = f"http://127.0.0.1:{server.server_port}/v1/integrations/google-sheets/preview-inventory-lookup"
                spreadsheet = "https://docs.google.com/spreadsheets/d/demo/edit?gid=7"
                payload = {"spreadsheet_url": spreadsheet, "search_url": SEARCH, "tracker_url": TRACKER, "after_row": 0}
                request = Request(url, data=json.dumps(payload).encode(),
                                  headers={"Authorization": "Bearer fixture", "Content-Type": "application/json"})
                try:
                    store.record_browser_tab(SEARCH, "Test Asgard")
                    with self.assertRaises(HTTPError) as blocked:
                        urlopen(request, timeout=5)
                    with blocked.exception as error:
                        self.assertEqual(error.code, 422)
                        self.assertEqual(json.load(error), {"error": "share_search_tabs_first"})
                    sheets.read_active_sheet.assert_not_called()
                    services.browser.run.assert_not_called()
                    store.record_browser_tab(TRACKER, "Test Tracker")
                    with urlopen(request, timeout=5) as response:
                        report = json.load(response)["preview"]
                    self.assertEqual(report["outcome"], "exact_match")
                    self.assertEqual(sheets.mock_calls, [call.read_active_sheet(spreadsheet)])
                finally:
                    server.shutdown()
                    thread.join(5)
