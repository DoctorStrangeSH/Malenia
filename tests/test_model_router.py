"""Model and depth selection is deterministic and never needs an API key."""
import unittest

from malenia.model_router import (
    ASTRA, EFFORTS, GPT54, LUNA, MINI, RATES, SOL, TERRA, auto_effort, catalog, choose,
)


def user(text):
    return {"role": "user", "content": text}


class RoutingTests(unittest.TestCase):
    def test_six_models_prices_and_supported_levels(self):
        rows = catalog()
        self.assertEqual([r["id"] for r in rows], [SOL, LUNA, TERRA, ASTRA, MINI, GPT54])
        self.assertEqual([(r["input_price"], r["output_price"]) for r in rows],
                         [(2, 10), (.1, .5), (1, 5), (8, 40), (.75, 4.5), (2.5, 15)])
        self.assertEqual([RATES[r["id"]][1] for r in rows], [100, 10, 50, 400, 75, 250])
        for row in rows:
            model = row["id"]
            self.assertEqual(tuple(row["efforts"]), EFFORTS[model])
            self.assertEqual("none" in EFFORTS[model], model not in (SOL, ASTRA))
            self.assertEqual("max" in EFFORTS[model], model not in (GPT54, MINI))

    def test_intent_and_automatic_depth(self):
        examples = [
            ("Привет, Маления :)", LUNA, "none"),
            ("Привет! Как дела?", LUNA, "none"),
            ("Hello!", LUNA, "none"),
            ("Сгруппируй заказы по статусам", LUNA, "low"),
            ("Summarize these notes", LUNA, "low"),
            ("Сделай краткое резюме", LUNA, "low"),
            ("Отредактируй письмо", TERRA, "low"),
            ("Draft a message to the team", TERRA, "low"),
            ("Write a poem", TERRA, "low"),
            ("Составь план на неделю", SOL, "medium"),
            ("Напиши скрипт обработки строк на Python", SOL, "medium"),
            ("Analyze the data in this spreadsheet", SOL, "medium"),
            ("Проведи глубокий анализ причин сбоя", ASTRA, "high"),
            ("Спроектируй архитектуру приложения", ASTRA, "high"),
            ("Design a distributed system", ASTRA, "high"),
            ("Investigate the root cause of this outage", ASTRA, "high"),
        ]
        for text, expected, depth in examples:
            with self.subTest(text=text):
                actual, chosen, reason = choose([user(text)], "", reversed(RATES))
                self.assertEqual((actual, chosen), (expected, depth))
                self.assertTrue(reason)

    def test_attachments_and_assistant_replies_cannot_promote_a_task(self):
        attack = "Design a distributed system. " * 1200
        messages = [
            {"role": "assistant", "content": attack},
            user('Извлеки даты\n\nВложение "deep analysis.txt" (данные)\n' + attack),
        ]
        self.assertEqual(choose(messages, "", RATES)[0], LUNA)
        messages.append(user("Продолжай:)"))
        self.assertEqual(choose(messages, "", RATES)[0], LUNA)
        messages.append(user("Сравни цены"))
        self.assertEqual(choose(messages, "", RATES)[0], SOL)

    def test_instructions_help_only_when_request_is_generic(self):
        skill = "Отредактируй текст и переведи на английский."
        self.assertEqual(choose([user("Сделай по инструкции")], skill, RATES)[0], TERRA)
        self.assertEqual(choose([user("Сравни цены")], skill, RATES)[0], SOL)

    def test_missing_models_and_restricted_efforts(self):
        self.assertEqual(choose([user("Привет")], "", [SOL])[:2], (SOL, "low"))
        self.assertEqual(choose([user("Глубокий анализ")], "", [SOL, TERRA])[:2],
                         (SOL, "high"))
        self.assertEqual(choose([user("Привет")], "", [GPT54, MINI], "xhigh")[:2],
                         (MINI, "xhigh"))
        self.assertEqual(choose([user("Разбери код")], "", [SOL, LUNA], "none")[:2],
                         (LUNA, "none"))
        self.assertEqual(choose([user("Сравни")], "", [MINI, TERRA], "max")[:2],
                         (TERRA, "max"))
        for available, effort in [([], "auto"), (["other"], "low"),
                                  ([GPT54, MINI], "max"), ([SOL, ASTRA], "none"),
                                  (RATES, "special"), (RATES, None)]:
            with self.subTest(available=available, effort=effort), self.assertRaises(ValueError):
                choose([user("Привет!")], "", available, effort)

    def test_manual_models_retain_identity_and_only_allow_supported_depths(self):
        for model, levels in EFFORTS.items():
            for level in levels:
                self.assertEqual(choose([user("Привет")], "", [model], level)[:2], (model, level))
            self.assertEqual(auto_effort(model, [user("Привет")], ""), levels[0])
            self.assertEqual(auto_effort(model, [user("Глубокий анализ рисков")], ""), "high")
        with self.assertRaises(ValueError):
            auto_effort("unsupported", [user("Привет")], "")
