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

    def test_unconfirmed_search_never_advances_to_tracker(self):
        for error in ("asgard_search_control_disabled", "asgard_search_control_unconfirmed", "asgard_search_state_changed", "asgard_search_fields_required"):
            with self.subTest(error=error):
                report = self.run_lookup(asgard={"error": error, "asgard_tab_retained": True})
                self.assertEqual(report["outcome"], error)
                self.assertIs(report["asgard_tab_retained"], True)
                self.assertFalse(report["tracker_checked"])
                self.assertTrue(report["read_only"])
                self.browser.run.assert_called_once_with(
                    "lookup_direct_asgard", {"order": ORDER, "search_url": SEARCH})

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

                    source = {**SOURCE, "spreadsheet_id": "test-sheet-01", "sheet_id": 41,
                              "values": [SOURCE["values"][0] + ["Наименование", "Комментарий"],
                                         *[row + ["", ""] for row in SOURCE["values"][1:]]]}
                    sheets.read_active_sheet.return_value = source
                    sheets.read_values.return_value = {"values": []}
                    services.browser.run.side_effect = [CARD, {
                        "order": ORDER, "keys": ["ANOMALIISC-901"], "cards": [ticket("ANOMALIISC-901")]}]
                    request = Request(url, data=json.dumps({**payload, "write_product": True}).encode(),
                                      headers={"Authorization": "Bearer fixture", "Content-Type": "application/json"})
                    with urlopen(request, timeout=5) as response:
                        report = json.load(response)["preview"]
                    self.assertEqual(report["sheet_write"], "name_saved")
                    self.assertEqual(report["outcome"], "exact_match")
                    self.assertFalse(report["read_only"])
                    sheets.write_verified_inventory_cells.assert_called_once_with(
                        "test-sheet-01", 41, "03.10", [{"row": 2, "column": 6, "value": "Тестовый товар"}])

                    # A second window or reload must not start another browser run
                    # while the original authenticated request is still in flight.
                    arrived, release = threading.Event(), threading.Event()
                    errors = []
                    def wait_for_result(*_args, **_kwargs):
                        arrived.set()
                        if not release.wait(5):
                            raise RuntimeError("fixture not released")
                        return {"error": "access_required"}
                    services.browser.run.side_effect = wait_for_result
                    request = Request(url, data=json.dumps(payload).encode(),
                                      headers={"Authorization": "Bearer fixture", "Content-Type": "application/json"})
                    def run_first():
                        try:
                            with urlopen(request, timeout=5) as response:
                                self.assertEqual(json.load(response)["preview"]["outcome"], "access_required")
                        except Exception as error:
                            errors.append(error)
                    worker = threading.Thread(target=run_first)
                    worker.start()
                    try:
                        self.assertTrue(arrived.wait(5))
                        with self.assertRaises(HTTPError) as occupied:
                            urlopen(request, timeout=5)
                        with occupied.exception as error:
                            self.assertEqual(error.code, 409)
                            self.assertEqual(json.load(error), {"error": "inventory_lookup_busy"})
                    finally:
                        release.set()
                        worker.join(5)
                    self.assertFalse(errors)
                    with urlopen(request, timeout=5) as response:
                        self.assertEqual(response.status, 200)

                finally:
                    server.shutdown()
                    thread.join(5)


class NameWritebackTests(unittest.TestCase):
    def setUp(self):
        import copy
        from malenia.inventory_name_writeback import save_inventory_product
        self.save = save_inventory_product
        self.source = copy.deepcopy({**SOURCE, "spreadsheet_id": "test-sheet-01", "sheet_id": 41,
                                     "values": [line[:] for line in SOURCE["values"]]})
        self.source["values"][0] += ["Наименование", "Комментарий"]
        for row in self.source["values"][1:]:
            row.extend(["", ""])
        self.grid = copy.deepcopy(self.source)
        self.sheets = Mock()
        self.sheets.read_active_sheet.return_value = self.grid
        self.sheets.read_values.return_value = {"values": []}
        self.report = {"source_row": 2, "products": [{"ssku": "70001", "title": "Тестовый товар (Аромат А)"}]}

    def test_exact_name_written_to_one_cell_after_formula_read(self):
        self.assertEqual(self.save(self.sheets, self.source, self.report), "name_saved")
        self.sheets.read_values.assert_called_once_with("test-sheet-01", "'03.10'!F2", value_render_option="FORMULA")
        self.sheets.write_verified_inventory_cells.assert_called_once_with(
            "test-sheet-01", 41, "03.10", [{"row": 2, "column": 6, "value": "Тестовый товар (Аромат А)"}])

    def test_multiple_products_leave_name_untouched_and_write_only_review(self):
        self.report["products"].append({"ssku": "70002", "title": "Тестовый товар (Аромат Б)"})
        self.assertEqual(self.save(self.sheets, self.source, self.report), "review_note_saved")
        args = self.sheets.write_verified_inventory_cells.call_args.args[-1]
        self.assertEqual(len(args), 1)
        self.assertEqual((args[0]["column"], args[0]["row"]), (7, 2))
        self.assertIn("связь с грузоместом не подтверждена", args[0]["value"])

    def test_existing_name_blocks_review_note_for_multiple_items(self):
        self.report["products"].append({"ssku": "70002", "title": "Тестовый товар (Аромат Б)"})
        self.sheets.read_values.side_effect = [{"values": []}, {"values": [["Заполнено вручную"]]}]
        self.assertEqual(self.save(self.sheets, self.source, self.report), "naming_existing_value")
        self.sheets.write_verified_inventory_cells.assert_not_called()

    def test_formula_existing_and_replay_are_not_writes(self):
        for cell, code in [('=""', "naming_formula_protected"),
                           ("Другой товар", "naming_existing_value"),
                           ("Тестовый товар (Аромат А)", "name_already_recorded")]:
            self.sheets.read_values.return_value = {"values": [[cell]]}
            self.assertEqual(self.save(self.sheets, self.source, self.report), code)
        self.sheets.write_verified_inventory_cells.assert_not_called()

    def test_moved_row_or_duplicate_column_and_source_failures_do_not_write(self):
        self.grid["values"][1][1] = "00070000042"
        self.assertEqual(self.save(self.sheets, self.source, self.report), "naming_source_changed")
        self.source["values"][0].append("Наименование")
        self.assertEqual(self.save(self.sheets, self.source, self.report), "naming_column_unconfirmed")
        self.assertEqual(self.save(self.sheets, self.source, {"source_row": 2}), "name_not_confirmed")
        self.sheets.write_verified_inventory_cells.assert_not_called()

    def test_does_not_claim_success_on_unconfirmed_grid_update(self):
        from malenia.google_sheets import GoogleSheetsError
        self.sheets.write_verified_inventory_cells.side_effect = GoogleSheetsError("request_timeout")
        self.assertEqual(self.save(self.sheets, self.source, self.report), "naming_write_unconfirmed")
        self.assertEqual(self.sheets.write_verified_inventory_cells.call_count, 1)
