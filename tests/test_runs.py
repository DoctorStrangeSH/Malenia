import io
import json
import tempfile
import threading
import unittest
from pathlib import Path

from malenia.assistant import Assistant
from malenia.providers import ChatResult, ModelRouter, OllamaProvider, OpenAICompatibleProvider
from malenia.settings import MemorySecretStore, SettingsStore
from malenia.store import TaskStore


class StreamingProvider:
    """Streams scripted answers; a script item may be a ChatResult with tool calls."""

    def __init__(self, script):
        self.id = "ollama"
        self.script = list(script)
        self.seen = []
        self.gate = None

    def list_models(self):
        return ["qwen3:4b"]

    def capabilities(self, model):
        return set()

    def chat(self, model, messages, tools=None, max_tokens=2048, temperature=0.4, json_mode=False,
             timeout=300, on_delta=None, cancel=None):
        self.seen.append(messages)
        item = self.script.pop(0) if self.script else ChatResult("ок")
        if isinstance(item, str):
            for word in item.split(" "):
                if self.gate is not None:
                    self.gate.wait(2)
                if cancel is not None and cancel.is_set():
                    from malenia.providers import Cancelled
                    raise Cancelled()
                if on_delta:
                    on_delta(word + " ")
            return ChatResult(item)
        return item


class RunBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = TaskStore(Path(self.tmp.name) / "db.sqlite3")
        self.settings = SettingsStore(self.store)

    def tearDown(self):
        self.tmp.cleanup()

    def assistant(self, script, background=False):
        self.local = StreamingProvider(script)
        router = ModelRouter(self.settings, MemorySecretStore(), lambda: ["qwen3:4b"], lambda *a: None, self.local)
        router.save_config({**router.config(), "mode": "local"})
        return Assistant(self.store, router, background=background)


class RunTests(RunBase):
    def test_answer_streams_with_visible_steps(self):
        tool = ChatResult("", tool_calls=[{"id": "c1", "name": "remember", "arguments": {"content": "Пользователь любит кофе"}}])
        assistant = self.assistant([tool, "Готово , запомнила"])
        run = assistant.start_run({"message": "Запомни: я люблю кофе"})
        state = assistant.poll_run(run["run_id"])
        self.assertTrue(state["done"])
        types = [e["type"] for e in state["events"]]
        self.assertEqual(types[0], "started")
        self.assertIn("step", types)
        text = "".join(e["text"] for e in state["events"] if e["type"] == "delta")
        self.assertEqual(text.strip(), "Готово , запомнила")
        steps = [e for e in state["events"] if e["type"] == "step"]
        self.assertEqual(steps[-1]["status"], "done")
        self.assertIn("Запоминаю", steps[-1]["label"])
        meta = state["result"]["message"]["meta"]
        self.assertEqual(meta["steps"][0]["tool"], "remember")
        self.assertEqual(assistant.poll_run(run["run_id"], state["next"])["events"], [])

    def test_stop_keeps_partial_answer(self):
        assistant = self.assistant(["раз два три четыре пять"], background=True)
        self.local.script = ["раз два три четыре пять"]
        gate = threading.Event()
        self.local.gate = gate
        run = assistant.start_run({"message": "Посчитай"})
        assistant.cancel_run(run["run_id"])
        gate.set()
        for _ in range(100):
            state = assistant.poll_run(run["run_id"])
            if state["done"]:
                break
            threading.Event().wait(0.02)
        self.assertTrue(state["done"])
        message = state["result"]["message"]
        self.assertTrue(message["meta"]["stopped"])

    def test_regenerate_and_edit(self):
        assistant = self.assistant(["первый", "второй", "третий"])
        first = assistant.chat({"message": "Вопрос"})
        cid = first["conversation_id"]
        again = assistant.chat({"conversation_id": cid, "regenerate": True})
        messages = assistant.get_conversation(cid)["messages"]
        self.assertEqual([m["content"] for m in messages], ["Вопрос", "второй"])
        self.assertEqual(again["user_message"]["id"], first["user_message"]["id"])
        # the repeated question is sent once, not twice
        self.assertEqual(sum(1 for m in self.local.seen[-1] if m["role"] == "user"), 1)
        assistant.chat({"conversation_id": cid, "message": "Другой вопрос", "edit_message_id": first["user_message"]["id"]})
        messages = assistant.get_conversation(cid)["messages"]
        self.assertEqual([m["content"] for m in messages], ["Другой вопрос", "третий"])

    def test_invalid_run_is_rejected_synchronously(self):
        assistant = self.assistant([])
        with self.assertRaises(Exception):
            assistant.start_run({"message": ""})


class FakeStream(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class Opener:
    def __init__(self, body):
        self.body = body
        self.requests = []

    def open(self, request, timeout=0):
        self.requests.append(json.loads(request.data))
        return FakeStream(self.body)


class ProviderStreamingTests(unittest.TestCase):
    def test_openai_sse_text_and_tool_calls(self):
        events = [
            {"choices": [{"delta": {"content": "При"}}]},
            {"choices": [{"delta": {"content": "вет"}}]},
            {"choices": [{"delta": {"tool_calls": [{"index": 0, "id": "x", "function": {"name": "calc", "arguments": "{\"a\":"}}]}}]},
            {"choices": [{"delta": {"tool_calls": [{"index": 0, "function": {"arguments": "1}"}}]}}]},
        ]
        body = "".join(f"data: {json.dumps(e)}\n\n" for e in events) + "data: [DONE]\n\n"
        opener = Opener(body.encode())
        pieces = []
        result = OpenAICompatibleProvider("groq", "https://x/v1", "k", opener).chat("m", [{"role": "user", "content": "hi"}], on_delta=pieces.append)
        self.assertEqual(pieces, ["При", "вет"])
        self.assertEqual(result.content, "Привет")
        self.assertEqual(result.tool_calls, [{"id": "x", "name": "calc", "arguments": {"a": 1}}])
        self.assertTrue(opener.requests[0]["stream"])

    def test_ollama_ndjson(self):
        lines = [{"message": {"content": "Да"}}, {"message": {"content": "!"}},
                 {"message": {"content": "", "tool_calls": [{"function": {"name": "calc", "arguments": {"a": 2}}}]}, "done": True}]
        opener = Opener("\n".join(json.dumps(l) for l in lines).encode())
        pieces = []
        result = OllamaProvider("http://127.0.0.1:11434", opener).chat("qwen3:4b", [{"role": "user", "content": "x"}], on_delta=pieces.append)
        self.assertEqual(result.content, "Да!")
        self.assertEqual(result.tool_calls[0]["name"], "calc")
        self.assertEqual(opener.requests[0]["keep_alive"], "30m")


if __name__ == "__main__":
    unittest.main()


class ProjectAndSearchTests(RunBase):
    def test_project_keeps_knowledge_scope_through_search_and_read(self):
        from malenia.agent_tools import ToolBox
        from malenia.kb import KnowledgeVault

        vault = KnowledgeVault(self.store, self.settings)
        root = Path(self.tmp.name) / "kb"
        for folder, name, content in (
            ("Work", "current", "---\nstatus: active\n---\n# Правила\nЗдесь проверено."),
            ("Work", "draft", "---\nstatus: draft\n---\n# Правила\nНовая гипотеза."),
            ("Work-extra", "other", "# Соседние правила\nПример другого проекта."),
        ):
            (root / folder).mkdir(parents=True, exist_ok=True)
            (root / folder / f"{name}.md").write_text(content, "utf-8")
        vault.configure({"folder": str(root)})
        vault.sync()
        assistant = self.assistant([
            ChatResult("", tool_calls=[
                {"id": "1", "name": "search_knowledge_base", "arguments": {"query": "Правила"}},
                {"id": "2", "name": "search_knowledge_base", "arguments": {"query": "несуществующееслово"}},
                {"id": "3", "name": "read_knowledge_document", "arguments": {"path": "Work-extra/other.md"}},
            ]),
            "В проекте есть действующая запись и черновик.",
        ])
        assistant.toolbox = ToolBox(self.store, self.settings, vault=vault)
        project = assistant.save_project({"name": "Работа", "kb_scope": "Work/"})
        reply = assistant.chat({"message": "Какие есть правила?", "project_id": project["id"], "private": True})
        history = self.local.seen[-1]
        system = history[0]["content"]
        self.assertIn("Work/current.md", system)
        self.assertNotIn("Work/draft.md", system)
        tool_messages = [m["content"] for m in history if m["role"] == "tool"]
        self.assertEqual(len(tool_messages), 3)
        found, misses = map(json.loads, tool_messages[:2])
        self.assertEqual({i["status"] for i in found["results"]}, {"active", "draft"})
        self.assertTrue(misses["documents"])
        self.assertIn("Документ не найден", tool_messages[2])
        self.assertNotIn("Work-extra", "\n".join([system, *tool_messages]))
        sources = reply["message"]["meta"]["knowledge"]
        self.assertEqual({(item["path"], item["status"]) for item in sources},
                         {("Work/current.md", "active"), ("Work/draft.md", "draft")})

    def test_projects_scope_instructions_and_search(self):
        assistant = self.assistant(["Готово", "Второй ответ"])
        project = assistant.save_project({"name": "Инвентаризация", "instructions": "Отвечай таблицей", "kb_scope": "05-Операционные-инструкции/"})
        reply = assistant.chat({"message": "Проверь заказ 123", "project_id": project["id"]})
        system = self.local.seen[-1][0]["content"]
        self.assertIn("Инвентаризация", system)
        self.assertIn("Отвечай таблицей", system)
        other = assistant.chat({"message": "Рецепт борща"})
        items = assistant.list_conversations(project_id=project["id"])
        self.assertEqual([c["id"] for c in items], [reply["conversation_id"]])
        found = assistant.list_conversations(query="борщ")
        self.assertEqual([c["id"] for c in found], [other["conversation_id"]])
        self.assertIn("борщ", found[0]["snippet"])
        assistant.update_conversation(reply["conversation_id"], {"pinned": True, "title": "Заказ 123"})
        first = assistant.list_conversations()[0]
        self.assertEqual((first["id"], first["pinned"], first["title"]), (reply["conversation_id"], True, "Заказ 123"))
        self.assertEqual(assistant.list_projects()[0]["conversations"], 1)
        assistant.delete_project(project["id"])
        self.assertIsNone(assistant.list_conversations()[0]["project_id"])


class CompressionTests(RunBase):
    def test_long_chat_is_summarised_and_summary_is_used(self):
        assistant = self.assistant([])
        cid = assistant.chat({"message": "Начало: мой склад — СЦ Север"})["conversation_id"]
        for index in range(16):
            assistant.chat({"conversation_id": cid, "message": f"Вопрос {index}"})
        with self.store._session() as db:
            row = db.execute("SELECT summary, summary_upto FROM conversations WHERE id = ?", (cid,)).fetchone()
        self.assertTrue(row["summary"])
        self.assertGreater(row["summary_upto"], 0)
        assistant.chat({"conversation_id": cid, "message": "А какой у меня склад?"})
        call = next(m for m in reversed(self.local.seen) if m[-1]["content"] == "А какой у меня склад?")
        system = call[0]["content"]
        self.assertIn("Краткое содержание начала", system)


class HonestyTests(RunBase):
    def test_promise_without_action_is_nudged_once_then_work_happens(self):
        tool = ChatResult("", tool_calls=[{"id": "c1", "name": "calculate", "arguments": {"expression": "2+2"}}])
        assistant = self.assistant(["Продолжаю работу, подожди пару минут", tool, "Готово: 4"])
        reply = assistant.chat({"message": "Посчитай 2+2"})
        self.assertEqual(reply["message"]["content"], "Готово: 4")
        nudges = [m for m in self.local.seen[1] if m["role"] == "user" and "Проверка от приложения" in m["content"]]
        self.assertEqual(len(nudges), 1)

    def test_table_of_system_data_without_looking_is_questioned(self):
        fake = "| Строка | Наименование |\n|---|---|\n| 3 | Футболка — Найдено в Asgard |"
        assistant = self.assistant([fake, "Эти данные не проверены — открою Asgard в следующем шаге."])
        reply = assistant.chat({"message": "Дай наименования"})
        self.assertIn("не проверены", reply["message"]["content"])


class ContextSizeTests(unittest.TestCase):
    def test_small_model_gets_16k_big_model_on_32gb_gets_8k(self):
        import json as _json
        from malenia.providers import OllamaProvider

        class Opener:
            def open(self, request, timeout=0):
                body = _json.dumps({"models": [{"name": "gemma4:12b", "size": 7_600_000_000},
                                               {"name": "gemma4:26b", "size": 18_000_000_000}]}).encode()
                return FakeStream(body)
        provider = OllamaProvider("http://127.0.0.1:11434", Opener())
        OllamaProvider._sizes_at = 0
        provider.ram_gb, provider.vram_gb = 31.9, 8
        self.assertEqual(provider.context_for("gemma4:12b"), 16384)
        self.assertEqual(provider.context_for("gemma4:26b"), 8192)
        provider.ram_gb = 64
        self.assertEqual(provider.context_for("gemma4:26b"), 16384)


class ContextSettingTests(RunBase):
    def test_user_context_choice_overrides_auto(self):
        assistant = self.assistant([])
        from malenia.providers import OllamaProvider
        router = assistant.router
        provider = OllamaProvider("http://127.0.0.1:1", None)
        router.ollama = provider
        router.save_config({**router.config(), "context": 32768})
        router.config()
        self.assertEqual(provider.context_for("gemma4:12b"), 32768)
        router.save_config({**router.config(), "context": "auto"})
        router.config()
        self.assertIsNone(provider.context_override)
