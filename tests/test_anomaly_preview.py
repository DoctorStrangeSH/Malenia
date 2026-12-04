import json
from malenia.anomaly_evidence import AnomalyEvidence
from test_browser_evidence import SnapshotTools
from test_runs import RunBase

ORDER = "00070000041"
ASGARD = "https://asgard.market.yandex-team.ru/preview"
TRACKER = "https://st.yandex-team.ru/"
LIST = TRACKER + "issues"
T1, T2 = "ANOMALIISC-900001", "ANOMALIISC-900002"
VARIANT = "Северный сад / Можжевельник"
AS_PAGE = {"url": ASGARD, "text": f"Карточка заказа\nЗаказ: {ORDER}\nВариант: {VARIANT}"}


def listing(*tickets, count=None):
    return {"url": LIST, "text": (f"Результаты поиска\nЗаказ: {ORDER}\n"
            f"Всего: {len(tickets) if count is None else count}\n" + "\n".join(tickets))}


def detail(ticket=T1, variant=VARIANT, site="СЦ Дзержинский", order=ORDER):
    return {"url": TRACKER+ticket, "text": f"Тикет: {ticket}\nСЦ: {site}\nЗаказ: {order}\nВариант: {variant}"}


class AnomalyPreviewTests(RunBase):
    def preview(self, *pages, **options):
        assistant = self.assistant(["Модель объявила аномалию без оснований."])
        assistant.toolbox = SnapshotTools(pages)
        assistant.toolbox.tools["browser_open"] = None
        urls = [ASGARD, LIST, TRACKER+T1, TRACKER+T2, TRACKER+"preview1", TRACKER+"preview2"][:len(pages)]
        request = f"Проверь аномалию заказа {ORDER} в Asgard и Трекере: " + " ".join(urls)
        result = assistant.poll_run(assistant.start_run({"message":request, "private":True, **options})["run_id"])
        self.assertIsNone(result["error"])
        self.assertFalse(any(e["type"]=="delta" for e in result["events"]))
        message = result["result"]["message"]
        self.assertNotIn("Модель объявила", message["content"])
        self.assertEqual(self.local.seen, [])
        self.assertEqual(assistant.get_conversation(result["result"]["conversation_id"])["messages"][-1]["content"],
                         message["content"])
        return message["content"]

    def test_unique_exact_card_links_evidence(self):
        answer = self.preview(AS_PAGE, listing(T1), detail())
        self.assertIn("Предлагаю «Аномалия»", answer)
        self.assertIn(TRACKER+T1, answer)
        self.assertIn(ORDER, answer)
        self.assertIn("можжевельник", answer)

    def test_wrong_variant_site_or_leading_zero_do_not_match(self):
        for d in (detail(variant="Северный сад / Кедр"), detail(site="СЦ Другой"),
                  detail(order=ORDER.lstrip("0"))):
            answer = self.preview(AS_PAGE, listing(T1), d)
            self.assertTrue(answer.startswith("Не подтверждено"))
            self.assertNotIn("Предлагаю", answer)

    def test_list_only_partial_and_truncated_are_not_enough(self):
        self.assertNotIn("Предлагаю", self.preview(AS_PAGE, listing(T1)))
        self.assertNotIn("Предлагаю", self.preview(AS_PAGE, listing(T1, count=2), detail()))
        self.assertNotIn("Предлагаю", self.preview(AS_PAGE, listing(T1), {**detail(),"note":"обрезано"}))

    def test_two_exact_do_not_pick_one(self):
        answer = self.preview(AS_PAGE, listing(T1,T2), detail(), detail(T2))
        self.assertIn("несколько", answer)
        self.assertIn(T1, answer)
        self.assertIn(T2, answer)
        self.assertNotIn("Предлагаю", answer)

    def test_contradictory_fresh_snapshots_fail_closed(self):
        self.assertNotIn("Предлагаю", self.preview(AS_PAGE, listing(T1), detail(), detail(variant="Другое")))
        self.assertNotIn("Предлагаю", self.preview(AS_PAGE, listing(T1), listing(T2), detail(), detail(T2)))

    def test_non_private_request_does_not_invoke_browser_or_model(self):
        assistant = self.assistant([])
        assistant.toolbox = SnapshotTools([])
        result = assistant.chat({"message":f"Проверь аномалию заказа {ORDER} {ASGARD}"})
        self.assertIn("Включите «Приватно»", result["message"]["content"])
        self.assertEqual(self.local.seen, [])

    def test_other_sites_are_never_opened(self):
        assistant = self.assistant([])
        assistant.toolbox = SnapshotTools([])
        assistant.toolbox.tools["browser_open"] = None
        result = assistant.chat({"message":f"Проверь аномалию заказа {ORDER} https://example.net/private", "private":True})
        self.assertTrue(result["message"]["content"].startswith("Не подтверждено"))
        self.assertEqual(result["message"]["meta"]["steps"], [])
        self.assertEqual(self.local.seen, [])

    def test_login_and_wrong_host_never_count(self):
        check = AnomalyEvidence(f"Проверь аномалию заказа {ORDER}")
        for page in (AS_PAGE, listing(T1), {**detail(),"url":"https://elsewhere.test/"+T1},
                     {**detail(),"title":"Авторизация"}):
            check.observe("browser_read", json.dumps(page))
        self.assertNotIn("Предлагаю", check.answer())


TITLE_A = "Ароматизатор Альтаир (Lake / Озеро)"
TITLE_B = "Ароматизатор Альтаир (Pine / Сосна)"
TITLE_C = "Ароматизатор Альтаир (Mint / Мята)"


def basket(*titles, extra="", end=True):
    rows = "\n".join(f"{title}\nКатегория\nГарантия продавца\nSSKU: {70001+i}" for i, title in enumerate(titles))
    return {"url": ASGARD, "text": (f"Покупатель\nRU Заказ {ORDER}\nПокупатель\nСостав заказа\n"
            + rows + "\n" + extra + ("\nКомментарии по заказу\n" + TITLE_B if end else ""))}


def visible_ticket(*orders, title=TITLE_B, closed=False, barcode=ORDER, table=True):
    _state = "Переоткрыть\n" if closed else ""
    body = (f"{T1}\nЗаголовок\n{_state}Укажите СЦ, с которого вы обращаетесь:\nСЦ МК Дзержинский КГТ\n"
            f"Идентификатор(ы):\n{barcode}\nНаименование товара:\n{title}\nКомментарии 5\n")
    if table:
        body += "Комбинированный поиск\nИдентификатор заказа\tБаркод\tТип\n"
        body += "\n".join(f"{order}\t7000321883\tВозврат" for order in orders)
    return {"url": TRACKER+T1,"text":body}


class VisibleLayoutTests(RunBase):
    def compute(self, *pages):
        check=AnomalyEvidence(f"Проверь аномалию заказа {ORDER}")
        for page in pages:
            check.observe("browser_open", json.dumps(page))
        return check.answer()

    def test_exact_second_position_and_actual_order_column(self):
        answer = self.compute(basket(TITLE_A,TITLE_B,TITLE_C), listing(T1),
                              visible_ticket(ORDER, barcode="9990000001234"))
        self.assertIn(TITLE_B.casefold(), answer)
        self.assertIn("Предлагаю", answer)

    def test_same_brand_wrong_variant_and_product_in_comments_do_not_match(self):
        answer = self.compute(basket(TITLE_A,TITLE_C), listing(T1), visible_ticket(ORDER))
        self.assertNotIn("Предлагаю", answer)

    def test_barcode_alone_and_ambiguous_tools_table_do_not_prove_order(self):
        for page in (visible_ticket(ORDER, table=False), visible_ticket("99900000021"),
                     visible_ticket(ORDER,"99900000021")):
            with self.subTest(page=page):
                self.assertNotIn("Предлагаю", self.compute(basket(TITLE_A,TITLE_B), listing(T1), page))

    def test_truncated_or_incomplete_basket_and_duplicate_title_fail_closed(self):
        for page in (basket(TITLE_A,TITLE_B,end=False),
                     basket(TITLE_A,TITLE_B,extra="Неизвестная позиция без SKU"),
                     basket(TITLE_B,TITLE_B), {**basket(TITLE_B),"note":"обрезано"}):
            with self.subTest(page=page):
                self.assertNotIn("Предлагаю", self.compute(page, listing(T1), visible_ticket(ORDER)))

    def test_does_not_propose_reopening_or_repeat_on_closed_match(self):
        answer = self.compute(basket(TITLE_A,TITLE_B), listing(T1), visible_ticket(ORDER, closed=True))
        self.assertIn("закрытой карточке", answer)
        self.assertNotIn("Предлагаю", answer)

    def test_exact_line_wrap_is_allowed_only_in_title_parenthesis(self):
        page=basket(TITLE_A,TITLE_B.replace("Сосна)", "\nСосна)"),TITLE_C)
        self.assertIn("Предлагаю", self.compute(page, listing(T1), visible_ticket(ORDER)))


class StructuredBridgeTests(RunBase):
    def test_compact_tool_snapshot_carries_only_structured_proof_in_anomaly_mode(self):
        from malenia.agent_tools import ToolBox
        from types import SimpleNamespace
        page = visible_ticket(table=False)
        page["tracker_order_table"] = {"version": 1, "order_ids": [ORDER]}
        seen = []
        def read(action, args):
            seen.append((action, args))
            return page
        tools = ToolBox(self.store, self.settings, browser=SimpleNamespace(run=read))
        normal = tools.run("browser_open", {"url":page["url"]}, "c")
        self.assertNotIn("tracker_order_table", normal["result"])
        checked = tools.run("browser_open", {"url":page["url"],"anomaly":True}, "c")
        self.assertTrue(seen[-1][1]["anomaly"])
        self.assertEqual(checked["result"]["tracker_order_table"]["order_ids"], [ORDER])
        check = AnomalyEvidence(f"Проверь аномалию заказа {ORDER}")
        for result in (basket(TITLE_A,TITLE_B), listing(T1), checked["result"]):
            check.observe("browser_open", json.dumps(result))
        self.assertIn("Предлагаю", check.answer())

    def test_malformed_structure_cannot_fall_back_to_flat_text(self):
        check = AnomalyEvidence(f"Проверь аномалию заказа {ORDER}")
        page = visible_ticket(ORDER)
        page["tracker_order_table"]={"version":1,"order_ids":[ORDER,"70000042"]}
        for result in (basket(TITLE_B), listing(T1), page):
            check.observe("browser_open", json.dumps(result))
        self.assertNotIn("Предлагаю", check.answer())

class RoutingDraftTests(RunBase):
    def exact(self, *pages):
        verdict = AnomalyEvidence(f"Проверь аномалию заказа {ORDER}")
        for page in pages:
            verdict.observe("browser_read", json.dumps(page))
        return verdict

    def setUp(self):
        super().setUp()
        self.rows = [{"order_id": ORDER, "cargo_place": "000607151"}]
        self.state = {"key": T1, "comments_complete": True, "already_identified": False,
                      "status_verified": True, "transition_label": "Передан по маршруту"}
        self.pages = (basket(TITLE_B), listing(T1), visible_ticket(ORDER))

    def test_uses_cargo_only_in_comment_and_order_only_for_transition(self):
        draft = self.exact(*self.pages).routing_draft(self.rows, ticket_state=self.state)
        self.assertEqual(draft, {"ticket": T1,
                                "comment": "Опознан с помощью инвента. Грузоместо: 000607151",
                                "transition": "Передан по маршруту", "order_number": ORDER,
                                "read_only": True})

    def test_refuses_identified_incomplete_or_wrong_state(self):
        for change in ({"already_identified": True}, {"already_identified": None},
                       {"comments_complete": False}, {"status_verified": False},
                       {"transition_label": "Закрыть"}, {"key": T2}):
            with self.subTest(change=change):
                self.assertIsNone(self.exact(*self.pages).routing_draft(
                    self.rows, ticket_state={**self.state, **change}))

    def test_refuses_incomplete_conflicting_or_closed_matches(self):
        for pages in (self.pages[:-1], (*self.pages, detail(variant="Другое")),
                      (basket(TITLE_B), listing(T1), visible_ticket(ORDER, closed=True))):
            self.assertIsNone(self.exact(*pages).routing_draft(self.rows, ticket_state=self.state))

    def test_refuses_unbound_or_ambiguous_inventory_rows(self):
        for rows in ([], self.rows * 2, [{"order_id": ORDER, "cargo_place": 607151}],
                     [{"order_id": ORDER.lstrip("0"), "cargo_place": "000607151"}],
                     self.rows + [{"order_id": "00070000042", "cargo_place": "000607151"}]):
            self.assertIsNone(self.exact(*self.pages).routing_draft(rows, ticket_state=self.state))
