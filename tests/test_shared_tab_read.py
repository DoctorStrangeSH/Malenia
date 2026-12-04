from malenia.browser_commands import BrowserCommands, claim
from test_runs import RunBase
from types import SimpleNamespace
import json
import threading

REQUEST = "Прочитай переданную вкладку и процитируй строку."
MARKER = "Фиолетовый маяк 712"

class SharedTabReadTests(RunBase):
    def test_read_is_automatic_and_reply_not_reused(self):
        assistant = self.assistant([MARKER, "Готово"])
        calls = []
        def read(action, args, timeout):
            calls.append((action,args))
            return {"text": MARKER, "url":"https://example.com/"}
        assistant.toolbox = SimpleNamespace(browser=SimpleNamespace(run=read), specs=lambda: [])
        state = assistant.poll_run(assistant.start_run({"message": REQUEST, "private": True})["run_id"])
        self.assertIsNone(state["error"])
        result = state["result"]
        self.assertEqual(result["message"]["content"], MARKER)
        self.assertEqual(calls, [("read_shared", {"url": ""})])
        self.assertIn(MARKER, json.dumps(self.local.seen[-1], ensure_ascii=False))
        self.assertTrue(result["message"]["meta"]["shared_page_read"])
        assistant.chat({"message":"Объясни, что такое радуга.", "conversation_id":result["conversation_id"]})
        self.assertNotIn(MARKER, json.dumps(self.local.seen[-1], ensure_ascii=False))
        self.assertEqual(len(calls), 1)

    def test_cloud_never_reads_and_no_model_called_for_unavailable_page(self):
        assistant = self.assistant([])
        calls = []
        def read(*args, **kwargs):
            calls.append(args)
            return {"error":"shared_tab_changed"}
        assistant.toolbox = SimpleNamespace(browser=SimpleNamespace(run=read), specs=lambda: [])
        cloud = assistant.chat({"message":REQUEST})
        self.assertIn("Включите «Приватно»", cloud["message"]["content"])
        self.assertFalse(calls)
        local = assistant.chat({"message":REQUEST,"private":True})
        self.assertTrue(local["message"]["content"].startswith("Не прочитано."))
        self.assertEqual(len(calls), 1)
        self.assertFalse(self.local.seen)

    def test_unrelated_chat_never_reads(self):
        assistant = self.assistant(["Нет"])
        assistant.toolbox = SimpleNamespace(browser=SimpleNamespace(run=lambda *a,**k: self.fail("unexpected read")),
                                            specs=lambda: [])
        assistant.chat({"message":"Не прочитай вкладку, а расскажи анекдот.", "private":True})

    def test_old_extension_cannot_claim_shared_read(self):
        commands = BrowserCommands(self.store)
        output = []
        thread = threading.Thread(target=lambda: output.append(commands.run("read_shared", {}, timeout=2)))
        thread.start()
        self.assertIsNone(claim(self.store))
        command = claim(self.store, wait=1, shared_read=True)
        self.assertIsNotNone(command)
        from malenia.browser_commands import finish
        finish(self.store, command["id"], {"text":MARKER})
        thread.join()
        self.assertEqual(output, [{"text": MARKER}])
