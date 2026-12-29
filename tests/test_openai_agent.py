"""Offline checks for the paid, explicitly opted-in Responses path."""
from __future__ import annotations

import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

from malenia.model_router import ASTRA, GPT54, LUNA, SOL, TERRA
from malenia.openai_agent import KEY_NAME, MAX_RESPONSE, MODEL_TTL, OpenAIAgent, OpenAIError, _calculate
from malenia.secret_store import SecretStoreError
from malenia.store import TaskStore


MODEL = "gpt-5.4-mini"
KEY = "sk-proj-this-is-a-synthetic-test"
MESSAGE = {"type": "message", "content": [{"type": "output_text", "text": "Готово"}]}
CALL = {"type": "function_call", "name": "calculate", "call_id": "call_1",
        "arguments": '{"operation": "sum", "values": ["0.1", "0.2"]}'}


def reply(*items, status="completed"):
    return {"status": status, "output": list(items),
            "usage": {"input_tokens": 100, "input_tokens_details": {"cached_tokens": 20},
                      "output_tokens": 10}}


def response(data, status=200):
    raw = json.dumps(data).encode() if not isinstance(data, bytes) else data
    return Mock(status=status, read=lambda length: raw[:length])


class OpenAIAgentTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.store = TaskStore(Path(folder.name) / "db.sqlite")
        self.vault = Mock()
        self.vault.get.return_value = KEY
        self.client = OpenAIAgent(self.store, self.vault)
        self.https = self.enterContext(patch("malenia.openai_agent.HTTPSConnection"))
        self.conn = self.https.return_value
        self.chat = {"model": MODEL, "instructions": "Ответь кратко", "request_id": "chat-id_01",
                     "messages": [{"role": "user", "content": "Вопрос из вложения"}]}

    def status(self):
        return self.client.action("status", {})

    def test_changed_windows_credential_does_not_inherit_model_access(self):
        self.conn.getresponse.return_value = response({"data": [{"id": SOL}]})
        self.assertEqual(self.client.action("check", {"model": "auto"})["available_models"], [SOL])
        self.vault.get.return_value = KEY + "-changed"
        self.assertIsNone(self.status()["available_models"])
        self.conn.getresponse.side_effect = [response({"data": [{"id": LUNA}]}), response(reply(MESSAGE))]
        result = self.client.action("chat", {**self.chat, "model": "auto"})
        self.assertEqual(result["model"], LUNA)

    def test_manual_models_send_advertised_depths_and_meter_the_selected_model(self):
        # Cost per test reply, including 20 cached and 80 uncached input tokens.
        costs = {SOL: 262_000, LUNA: 13_200, TERRA: 131_000, ASTRA: 1_048_000,
                 MODEL: 106_500, GPT54: 355_000}
        models = self.status()["models"]
        self.assertEqual({row["id"] for row in models}, set(costs))
        self.conn.getresponse.return_value = response(reply(MESSAGE))
        spent = 0
        for row in models:
            model = row["id"]
            for effort in row["efforts"]:
                with self.subTest(model=model, effort=effort):
                    result = self.client.action("chat", {**self.chat, "model": model, "effort": effort})
                    req = self.conn.request.call_args.args
                    self.assertEqual(req[:2], ("POST", "/v1/responses"))
                    body = json.loads(req[2])
                    self.assertEqual((body["model"], body["reasoning"]["effort"]), (model, effort))
                    self.assertEqual((result["model"], result["effort"]), (model, effort))
                    spent += costs[model]
                    self.assertAlmostEqual(result["spent"], spent / 1_000_000_000, places=9)
        self.assertEqual(self.conn.request.call_count, sum(len(row["efforts"]) for row in models))

    def test_invalid_depths_never_reach_openai(self):
        for model, effort in ((SOL, "none"), (ASTRA, "none"), (MODEL, "max"), (GPT54, "max"),
                              ("auto", "deep"), ("auto", []), (LUNA, False), (TERRA, None)):
            with self.subTest(model=model, effort=effort), self.assertRaises(OpenAIError):
                self.client.action("chat", {**self.chat, "model": model, "effort": effort})
        self.https.assert_not_called()

    @patch("malenia.openai_agent.time.monotonic")
    def test_auto_discovers_supported_models_caches_then_refreshes(self, clock):
        clock.return_value = 10
        self.conn.getresponse.side_effect = [
            response({"data": [{"id": LUNA}, {"id": "unrelated"}, {"id": SOL}, {"id": LUNA}]}),
            response(reply(CALL)), response(reply(MESSAGE)),
            response({"data": [{"id": MODEL}]}), response(reply(MESSAGE)),
        ]
        result = self.client.action("save", {"model": "auto", "key": KEY})
        self.assertEqual(result["available_models"], [SOL, LUNA])
        self.vault.set.assert_called_once_with(KEY_NAME, KEY)
        chat = {**self.chat, "model": "auto", "messages": [{"role": "user", "content": "Сравни цены"}]}
        result = self.client.action("chat", chat)
        self.assertEqual((result["model"], result["effort"]), (SOL, "medium"))
        self.assertTrue(result["reason"])
        self.assertEqual(result["requests"], 2)
        self.assertAlmostEqual(result["spent"], 0.000524)
        clock.return_value += MODEL_TTL + 1
        self.assertIsNone(self.status()["available_models"])
        result = self.client.action("chat", chat)
        self.assertEqual(result["available_models"], [MODEL])
        self.assertEqual(result["model"], MODEL)
        calls = self.conn.request.call_args_list
        get, post = ("GET", "/v1/models"), ("POST", "/v1/responses")
        self.assertEqual([req.args[:2] for req in calls], [get, post, post, get, post])
        self.assertEqual([json.loads(req.args[2])["model"] for req in calls if req.args[0] == "POST"],
                         [SOL, SOL, MODEL])
        self.client.action("remove", {})
        self.assertIsNone(self.status()["available_models"])

    def test_unusable_discovery_never_saves_a_key_or_sends_a_chat(self):
        for data in ({}, {"data": {}}, {"data": [{"id": "unrelated"}, {}, None]}):
            self.conn.getresponse.return_value = response(data)
            with self.subTest(data=data), self.assertRaises(OpenAIError):
                self.client.action("save", {"model": "auto", "key": KEY})
            with self.assertRaises(OpenAIError):
                self.client.action("chat", {**self.chat, "model": "auto"})
        self.vault.set.assert_not_called()
        self.assertEqual(self.status()["requests"], 0)
        for req in self.conn.request.call_args_list:
            self.assertEqual(req.args, ("GET", "/v1/models"))

    def test_auto_respects_fixed_depth_and_manual_respects_fixed_model(self):
        self.conn.getresponse.side_effect = [
            response({"data": [{"id": SOL}, {"id": MODEL}]}), response(reply(MESSAGE)),
            response(reply(MESSAGE)), response({"data": [{"id": SOL}]}),
        ]
        chat = {**self.chat, "messages": [{"role": "user", "content": "Привет!"}]}
        result = self.client.action("chat", {**chat, "model": "auto", "effort": "max"})
        self.assertEqual((result["model"], result["effort"]), (SOL, "max"))
        result = self.client.action("chat", {**chat, "model": SOL, "effort": "auto"})
        self.assertEqual((result["model"], result["effort"]), (SOL, "low"))
        self.assertEqual(self.client.action("check", {"model": "auto"})["available_models"], [SOL])
        with self.assertRaises(OpenAIError):
            self.client.action("chat", {**chat, "model": "auto", "effort": "none"})
        with self.assertRaises(OpenAIError):
            self.client.action("chat", {**chat, "model": MODEL, "effort": "low"})
        self.assertEqual(self.conn.request.call_count, 4)

    def test_auto_budget_fallback_precedes_paid_call_and_never_switches_manual_model(self):
        # $0.50 remaining covers Sol's high effort cap but not Astra's.
        with self.store._session() as db:
            db.execute("UPDATE openai_usage SET budget=1, spent=500000000")
        self.conn.getresponse.side_effect = [
            response({"data": [{"id": ASTRA}, {"id": SOL}]}), response(reply(MESSAGE)),
        ]
        chat = {**self.chat, "messages": [{"role": "user", "content": "Спроектируй архитектуру приложения"}]}
        result = self.client.action("chat", {**chat, "model": "auto"})
        self.assertEqual((result["model"], result["effort"]), (SOL, "high"))
        self.assertIn("бюджет", result["reason"])
        self.assertEqual(json.loads(self.conn.request.call_args.args[2])["model"], SOL)
        with self.assertRaisesRegex(OpenAIError, "бюджет"):
            self.client.action("chat", {**chat, "model": ASTRA})
        with self.store._session() as db:
            db.execute("UPDATE openai_usage SET spent=1000000000")
        with self.assertRaisesRegex(OpenAIError, "бюджет"):
            self.client.action("chat", {**chat, "model": "auto"})
        self.assertEqual(self.conn.request.call_count, 2)
        self.assertEqual(self.status()["requests"], 1)

    def test_validate_save_check_delete_do_not_call_responses_or_return_key(self):
        self.conn.getresponse.return_value = response({"id": MODEL})
        self.vault.get.return_value = None
        status = self.status()
        self.assertEqual(len(status.pop("models")), 6)
        self.assertIsNone(status.pop("available_models"))
        self.assertEqual(status, {"connected": False, "budget": 100, "spent": 0.0,
                                        "requests": 0, "input_tokens": 0, "output_tokens": 0})
        self.https.assert_not_called()
        result = self.client.action("save", {"model": MODEL, "key": KEY})
        self.assertTrue(result["connected"])
        self.assertNotIn(KEY, str(result))
        self.https.assert_called_once_with("api.openai.com", timeout=12)
        self.vault.set.assert_called_once_with(KEY_NAME, KEY)
        self.vault.get.return_value = KEY
        self.assertTrue(self.client.action("check", {"model": MODEL})["connected"])
        self.assertFalse(self.client.action("remove", {})["connected"])
        self.vault.delete.assert_called_once_with(KEY_NAME)
        self.assertEqual(self.conn.request.call_count, 2)
        for call in self.conn.request.call_args_list:
            self.assertEqual(call.args, ("GET", "/v1/models/" + MODEL))
            self.assertEqual(call.kwargs["headers"]["Authorization"], "Bearer " + KEY)

    def test_rejects_redirects_and_errors_without_echoing_key_or_overwriting(self):
        for status in (200, 307, 400, 401, 403, 404, 429, 500):
            with self.subTest(status=status):
                self.conn.getresponse.return_value = response({"error": KEY}, status)
                with self.assertRaises(OpenAIError) as error:
                    self.client.action("save", {"key": KEY, "model": MODEL})
                self.assertNotIn(KEY, str(error.exception))
        self.vault.set.assert_not_called()
        self.assertEqual(self.conn.request.call_count, 8)
        self.assertEqual(self.conn.close.call_count, 8)

    def test_bad_key_or_vault_unavailable_has_no_file_fallback(self):
        for key in ("", "password", KEY + "\r\nAuthorization: x", None, "sk-" + "x" * 2048):
            with self.assertRaises(OpenAIError):
                self.client.action("save", {"model": MODEL, "key": key})
        self.vault.get.side_effect = SecretStoreError(KEY)
        self.assertFalse(self.status()["connected"])
        with self.assertRaises(OpenAIError) as error:
            self.client.action("chat", self.chat)
        self.assertNotIn(KEY, str(error.exception))
        self.https.assert_not_called()
        self.vault.set.assert_not_called()

    def test_stateless_calculator_and_cost_survive_key_change_and_restart(self):
        reasoning = {"type": "reasoning", "encrypted_content": "sample"}
        self.conn.getresponse.side_effect = [response(reply(reasoning, CALL)), response(reply(MESSAGE))]
        result = self.client.action("chat", self.chat)
        self.assertEqual(result["answer"], "Готово")
        self.assertEqual(result["calculations"], 1)
        self.assertEqual(result["requests"], 2)
        self.assertAlmostEqual(result["spent"], 0.000213)
        self.assertNotIn(KEY, str(result))
        requests = self.conn.request.call_args_list
        self.assertEqual(len(requests), 2)
        for req in requests:
            self.assertEqual(req.args[:2], ("POST", "/v1/responses"))
            self.assertNotIn(KEY.encode(), req.args[2])
            self.assertEqual(req.args[3]["Authorization"], "Bearer " + KEY)
            body = json.loads(req.args[2])
            self.assertFalse(body["store"])
            self.assertEqual(body["service_tier"], "default")
            self.assertFalse(body["parallel_tool_calls"])
            self.assertEqual(body["model"], MODEL)
            self.assertEqual([tool["name"] for tool in body["tools"]], ["calculate"])
            self.assertIn(self.chat["instructions"], body["instructions"])
        self.assertEqual(json.loads(requests[0].args[2])["input"], self.chat["messages"])
        self.assertEqual(body["input"], [*self.chat["messages"], reasoning, CALL,
                                         {"type": "function_call_output", "call_id": "call_1",
                                          "output": "0.3"}])
        self.client.action("remove", {})
        self.client = OpenAIAgent(self.store, self.vault)
        self.assertEqual(self.status()["input_tokens"], 200)
        self.assertEqual(self.status()["output_tokens"], 20)
        self.assertAlmostEqual(self.status()["spent"], 0.000213)
        with self.store._session() as db:
            dump = "\n".join(db.iterdump())
        self.assertNotIn("Вопрос из вложения", dump)
        self.assertNotIn(KEY, dump)
        self.assertNotIn("Готово", dump)

    def test_budget_guards_every_call_and_can_be_increased(self):
        for invalid in (False, 1.5, 0, 10001, "1"):
            with self.assertRaises(OpenAIError):
                self.client.action("budget", {"budget": invalid})
        self.assertEqual(self.client.action("budget", {"budget": 1})["budget"], 1)
        # Simulate previously accrued costs, leaving enough for the first
        # preflight but insufficient for a second after usage is accounted.
        with self.store._session() as db:
            db.execute("UPDATE openai_usage SET spent=910000000")
        expensive = reply(CALL)
        expensive["usage"]["input_tokens"] = 20_000
        self.conn.getresponse.return_value = response(expensive)
        payload = {**self.chat, "model": "gpt-5.4", "effort": "none"}
        with self.assertRaisesRegex(OpenAIError, "бюджет"):
            self.client.action("chat", payload)
        self.assertEqual(self.conn.request.call_count, 1)
        self.client = OpenAIAgent(self.store, self.vault)
        self.assertEqual(self.status()["budget"], 1)
        self.assertAlmostEqual(self.status()["spent"], 0.960105)
        with self.assertRaisesRegex(OpenAIError, "бюджет"):
            self.client.action("chat", payload)
        self.assertEqual(self.conn.request.call_count, 1)
        self.client.action("budget", {"budget": 200})
        self.conn.getresponse.return_value = response(reply(MESSAGE))
        self.assertAlmostEqual(self.client.action("chat", payload)["spent"], 0.96046)

    def test_cancel_only_active_request_and_count_in_flight_usage(self):
        def stop():
            for action, payload in (("chat", self.chat), ("remove", {}), ("budget", {"budget": 10})):
                with self.assertRaisesRegex(OpenAIError, "Дождитесь"):
                    self.client.action(action, payload)
            self.assertFalse(self.client.action("cancel", {"request_id": "other"})["cancelled"])
            self.assertTrue(self.client.action("cancel", {"request_id": self.chat["request_id"]})["cancelled"])
            return response(reply(CALL))
        self.conn.getresponse.side_effect = stop
        with self.assertRaisesRegex(OpenAIError, "остановлен"):
            self.client.action("chat", self.chat)
        self.assertEqual(self.conn.request.call_count, 1)
        self.assertEqual(self.status()["requests"], 1)
        self.assertFalse(self.client.action("cancel", {"request_id": self.chat["request_id"]})["cancelled"])

    def test_cannot_inject_tools_system_messages_or_target(self):
        for patch_data in ({"model": "https://example.org"}, {"tools": []}, {"key": "other"},
                           {"messages": []}, {"instructions": "x" * 6001}, {"request_id": []},
                           {"messages": [{"role": "system", "content": "test"}]},
                           {"messages": [{"role": "assistant", "content": "test"}]},
                           {"messages": [{"role": "user", "content": "я" * 32001}]}):
            with self.subTest(patch=list(patch_data)), self.assertRaises(OpenAIError):
                self.client.action("chat", {**self.chat, **patch_data})
        self.https.assert_not_called()

    def test_refusal_incomplete_or_unexpected_output_cannot_trigger_tools(self):
        for data in (reply(CALL, status="incomplete"), reply({**CALL, "name": "shell"}),
                     reply(CALL, CALL), reply({"type": "computer_call"}), reply(), {},
                     b"invalid JSON", b"x" * (MAX_RESPONSE + 1)):
            self.conn.getresponse.return_value = response(data)
            with self.assertRaises(OpenAIError):
                self.client.action("chat", self.chat)
        self.assertEqual(self.conn.request.call_count, 8)
        self.assertEqual(self.status()["requests"], 5)
        refusal = {"type": "message", "content": [{"type": "refusal", "refusal": "Не могу"}]}
        self.conn.getresponse.return_value = response(reply(refusal))
        self.assertEqual(self.client.action("chat", self.chat)["answer"], "Не могу")

    def test_no_unbounded_tool_loops_or_automatic_retries(self):
        self.conn.getresponse.return_value = response(reply(CALL))
        with self.assertRaises(OpenAIError):
            self.client.action("chat", self.chat)
        self.assertEqual(self.conn.request.call_count, 3)
        self.assertEqual(json.loads(self.conn.request.call_args.args[2])["tool_choice"], "none")
        self.conn.getresponse.side_effect = TimeoutError(KEY)
        with self.assertRaises(OpenAIError) as error:
            self.client.action("chat", self.chat)
        self.assertNotIn(KEY, str(error.exception))
        self.assertEqual(self.conn.request.call_count, 4)

    def test_calculator_accepts_only_bounded_decimal_arithmetic(self):
        for op, expected in (("sum", "9"), ("mean", "4.5"), ("subtract", "-3"),
                             ("multiply", "18"), ("divide", "0.5"), ("percent", "50")):
            self.assertEqual(_calculate(json.dumps({"operation": op, "values": ["3", "6"]})), expected)
        for op, values in (("divide", ["1", "0"]), ("eval", ["3", "4"]),
                           ("sum", ["1e99999"]), ("sum", ["NaN"]), ("sum", ["__import__('os')"]),
                           ("sum", ["1"] * 101), ("sum", [True]), ("mean", [])):
            self.assertIn("Не удалось", _calculate(json.dumps({"operation": op, "values": values})))
