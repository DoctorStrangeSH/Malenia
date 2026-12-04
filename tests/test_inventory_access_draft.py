from malenia.agent_tools import ToolBox
from malenia.inventory_access_draft import inventory_access_draft
from test_runs import RunBase

ORDER = "00070000041"
ASGARD = "https://asgard.market.yandex-team.ru/preview"
BASE = f"Проверь аномалию заказа {ORDER} {ASGARD}"


class InventoryAccessDraftTests(RunBase):
    def run_denial(self, prompt, response):
        assistant = self.assistant([])
        calls = []
        class Browser:
            def run(self, action, args):
                calls.append((action,args))
                return response
        assistant.toolbox = ToolBox(self.store, self.settings, browser=Browser())
        result = assistant.chat({"message": prompt, "private": True})
        self.assertEqual([a for a,_ in calls], ["open"])
        self.assertEqual(result["message"]["meta"]["actions"], [])
        self.assertEqual(self.local.seen, [])
        return result["message"]["content"]

    def test_draft_from_explicit_inventory_date_only(self):
        result = self.run_denial(BASE+" по листу инвентаризации от 2026-12-04", {"error":"access_required"})
        self.assertIn("Черновик", result)
        self.assertIn(ORDER, result)
        self.assertIn("04.12.2026", result)
        self.assertIn("не заполняла", result)

    def test_no_draft_without_valid_and_explicit_inventory_date(self):
        for extra in ("", " проверка инвента", " от 04.12.2026",
                      " по листу инвентаризации от 31.02.2026",
                      " по листу инвентаризации от 04.12.2026 и из листа Инвенты от 03.12.2026"):
            self.assertIsNone(inventory_access_draft(ORDER, BASE+extra))
        result = self.run_denial(BASE, {"error":"access_required"})
        self.assertNotIn("Черновик для", result)

    def test_unrelated_read_error_is_not_access_request(self):
        answer = self.run_denial(BASE+" по листу инвентаризации от 04.12.2026", {"error":"browser_timeout"})
        self.assertNotIn("Черновик для", answer)
        self.assertNotIn("просит указать основание", answer)

    def test_legacy_page_denial_uses_same_safe_route(self):
        response = {"url":ASGARD, "text":"Доступ запрещён. Укажите обоснование."}
        self.assertIn("Черновик", self.run_denial(BASE+" из листа Инвенты от 04.12.2026", response))
