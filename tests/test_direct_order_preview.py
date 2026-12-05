import unittest
from unittest.mock import Mock
from malenia.direct_order_preview import direct_order_preview


ORDER = "00070000041"
HOST = "https://asgard.market.yandex-team.ru"
SEARCH = HOST + "/orders"
CARD = {"url": HOST + "/order/4711", "text":
        f"RU Заказ {ORDER}\nСостав заказа\nТестовый товар\nSSKU: 70001\nКомментарии по заказу"}
SOURCE = {"sheet_title": "03.10", "gid_selected": True, "values": [
    ["Дата выгрузки", "ID заказа", "Грузоместо", "Стоимость", "Статус"],
    ["2026-09-29", ORDER, "00009172", 100, "В работе"],
    ["2026-09-29", "LO-13", "00009173", 100, "В работе"],
]}


class DirectAsgardPreviewTests(unittest.TestCase):
    def test_exact_row_requests_one_read_and_does_not_expose_identifiers(self):
        browser = Mock()
        browser.run.return_value = CARD
        verdict = direct_order_preview(SOURCE, 2, SEARCH, browser)
        browser.run.assert_called_once_with("lookup_direct_asgard", {"order": ORDER, "search_url": SEARCH})
        self.assertEqual(verdict, {"source_row": 2, "read_only": True, "tracker_checked": False,
                                   "outcome": "asgard_card_verified", "product_count": 1})
        self.assertNotIn(ORDER, str(verdict))

    def test_access_denial_ends_without_another_command(self):
        browser = Mock()
        browser.run.return_value = {"error": "access_required"}
        verdict = direct_order_preview(SOURCE, 2, SEARCH, browser)
        self.assertEqual(verdict["outcome"], "access_required")
        self.assertEqual(browser.run.call_count, 1)

    def test_missing_tab_non_direct_wrong_host_or_wrong_order_are_not_success(self):
        browser = Mock()
        self.assertEqual(direct_order_preview(SOURCE, 3, SEARCH, browser)["outcome"], "not_a_ready_direct_order")
        self.assertEqual(direct_order_preview({**SOURCE, "gid_selected": False}, 2, SEARCH, browser)["outcome"], "select_tab")
        with self.assertRaisesRegex(ValueError, "invalid_asgard_search_url"):
            direct_order_preview(SOURCE, 2, "https://elsewhere.test/orders", browser)
        browser.run.assert_not_called()
        for result in ({**CARD, "url": "https://elsewhere.test/order/4711"},
                       {**CARD, "text": CARD["text"].replace(ORDER, "00070000042")},
                       {**CARD, "truncated": True}):
            browser.run.return_value = result
            self.assertEqual(direct_order_preview(SOURCE, 2, SEARCH, browser)["outcome"], "asgard_order_unconfirmed")
