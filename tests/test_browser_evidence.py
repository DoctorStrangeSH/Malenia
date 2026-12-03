import json

from malenia.browser_evidence import BrowserEvidence
from malenia.providers import ChatResult
from test_runs import RunBase


ASGARD = "https://asgard.market.yandex-team.ru/"
TRACKER = "https://st.yandex-team.ru/"
ORDER = "00012345678"
TICKET = "ANOMALIISC-123456"
CLAIM = "Карточка открылась. Трекер прочитан, заказ проверен."


class SnapshotTools:
    """Test the chat loop, not a signed-in service; return extension-shaped payloads."""
    def __init__(self, results):
        self.results = iter(results)
        self.tools = {"browser_read": None, "browser_tabs": None}

    def specs(self):
        return [{"type": "function", "function": {"name": name}} for name in self.tools]

    def run(self, name, args, conversation_id):
        outcome = next(self.results)
        return outcome if isinstance(outcome, str) or outcome.get("status") else {"status": "done", "result": outcome}


def read_call(name="browser_read"):
    return ChatResult("", tool_calls=[{"id": name, "name": name, "arguments": {}}])


class BrowserEvidenceTests(RunBase):
    def run_check(self, text, scripted, snapshots=()):
        assistant = self.assistant(scripted)
        assistant.toolbox = SnapshotTools(snapshots)
        state = assistant.poll_run(assistant.start_run({"message": text, "private": True})["run_id"])
        self.assertTrue(state["done"])
        self.assertIsNone(state["error"])
        self.assertFalse(any(event["type"] == "delta" for event in state["events"]))
        reply = state["result"]
        saved = assistant.get_conversation(reply["conversation_id"])["messages"][-1]["content"]
        self.assertEqual(saved, reply["message"]["content"])
        return saved

    def test_unsubstantiated_claim_is_never_streamed_or_saved(self):
        reply = self.run_check(f"Проверь заказ {ORDER} в Асгарде и Трекере", [CLAIM])
        self.assertTrue(reply.startswith("Не проверено: Asgard, Трекер"))
        self.assertNotIn(CLAIM, reply)

    def test_list_and_failed_read_are_not_evidence(self):
        reply = self.run_check(f"Найди заказ {ORDER} в Асгарде", [
            read_call("browser_tabs"), read_call(), CLAIM,
        ], [{"url": ASGARD, "text": ORDER}, {"status": "error", "error": "Нет рабочей вкладки"}])
        self.assertTrue(reply.startswith("Не проверено: Asgard"))

    def test_partial_read_reports_only_missing_source(self):
        reply = self.run_check(f"Сверь заказ {ORDER} в Асгарде с Трекером {TICKET}", [read_call(), CLAIM],
                               [{"url": ASGARD, "text": f"Карточка заказа {ORDER}"}])
        self.assertTrue(reply.startswith("Не проверено: Трекер"))
        self.assertNotIn(CLAIM, reply)

    def test_current_matching_records_allow_response(self):
        reply = self.run_check(f"Сверь заказ {ORDER} в Асгарде с Трекером {TICKET}", [
            read_call(), read_call(), "Два источника открылись.",
        ], [{"url": ASGARD, "text": f"Заказ {ORDER}"}, {"url": TRACKER, "text": f"Запись {TICKET}"}])
        self.assertEqual(reply, "Два источника открылись.")

    def test_search_input_wrong_record_denials_and_wrong_origin_do_not_count(self):
        evidence = BrowserEvidence(f"Найди заказ {ORDER} в Asgard")
        for snapshot in (
            {"url": ASGARD + f"?q={ORDER}", "text": "Поиск", "elements": f"Поле {ORDER}"},
            {"url": ASGARD, "text": f"Карточка 1{ORDER}"},
            {"url": ASGARD, "text": f"Доступ запрещён: {ORDER}"},
            {"url": ASGARD, "title": "Авторизация", "text": ORDER},
            {"url": ASGARD.rstrip("/") + ".example.com", "text": ORDER},
            {"url": ASGARD, "error": "no_work_tab", "text": ORDER},
        ):
            evidence.observe("browser_read", json.dumps(snapshot))
            self.assertEqual(evidence.unverified(), ["Asgard"])

    def test_documentation_and_tab_discovery_are_not_live_comparisons(self):
        for text in ("Как проверить заказ в Asgard?", "Проверка доступа: вызови инструмент списка подключённых вкладок Асгарда"):
            self.assertFalse(BrowserEvidence(text).required)

    def test_record_from_previous_turn_does_not_count(self):
        assistant = self.assistant([read_call(), "Открыла.", CLAIM])
        assistant.toolbox = SnapshotTools([{"url": ASGARD, "text": f"Карточка {ORDER}"}])
        first = assistant.chat({"message": f"Проверь {ORDER} в Асгарде"})
        self.assertEqual(first["message"]["content"], "Открыла.")
        second = assistant.chat({"message": f"Сверь {ORDER} в Асгарде ещё раз", "conversation_id": first["conversation_id"]})
        self.assertTrue(second["message"]["content"].startswith("Не проверено: Asgard"))
