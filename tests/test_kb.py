import io
import tempfile
import unittest
import zipfile
from pathlib import Path

from malenia.agent_tools import ToolBox
from malenia.kb import KnowledgeBaseError, KnowledgeVault, split_sections
from malenia.settings import MemorySecretStore, SettingsStore
from malenia.store import TaskStore

DOC = """---
title: Наименования товаров
type: operational-instruction
status: active
---
# Наименования товаров
Вступление.
## 4. Маршрут A — прямые цифровые заказы
Открой Asgard → Заказы и найди номер заказа.
## 5. Маршрут B — логистические заказы LO
Ищи в логистике только цифры номера.
### 5.1. Если не найдено
Отметь допущение в комментарии.
"""


class FakeResponse(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class FakeOpener:
    def __init__(self, data):
        self.data, self.requests = data, []

    def open(self, request, timeout=0):
        self.requests.append(request)
        return FakeResponse(self.data)


class KnowledgeVaultTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.store = TaskStore(root / "db.sqlite3")
        self.settings = SettingsStore(self.store)
        self.secrets = MemorySecretStore()
        self.folder = root / "vault"
        (self.folder / "05-Инструкции").mkdir(parents=True)
        (self.folder / ".obsidian").mkdir()
        (self.folder / "05-Инструкции" / "NAMING.md").write_text(DOC, "utf-8")
        (self.folder / ".obsidian" / "skip.md").write_text("# hidden", "utf-8")

    def tearDown(self):
        self.tmp.cleanup()

    def test_sections_keep_heading_path(self):
        headings = [h for h, _ in split_sections(DOC.split("---\n", 2)[2], "Doc")]
        self.assertIn("Doc › 5. Маршрут B — логистические заказы LO › 5.1. Если не найдено", headings)
        self.assertIn("Doc › 4. Маршрут A — прямые цифровые заказы", headings)

    def test_folder_sync_and_search_picks_route_by_identifier(self):
        vault = KnowledgeVault(self.store, self.settings, self.secrets)
        vault.configure({"folder": str(self.folder)})
        info = vault.sync()
        self.assertEqual(info["documents"], 1)
        self.assertEqual(info["items"][0]["title"], "Наименования товаров")
        top = vault.search("какой товар в заказе LO-1024583296", 1)[0]
        self.assertIn("LO", top["heading"])
        top = vault.search("наименование для 61225672960", 1)[0]
        self.assertIn("Маршрут A", top["heading"])
        self.assertEqual(vault.search("", 3), [])
        self.assertEqual(vault.search('"*) OR (', 3), [])

    def test_context_for_scope_never_falls_back_to_other_projects(self):
        north = self.folder / "North"
        south = self.folder / "South"
        north.mkdir()
        south.mkdir()
        (north / "RULE.md").write_text("# Север\nОбщее слово: только Север использует правило.", "utf-8")
        (south / "RULE.md").write_text("# Маяк\nОбщее слово: только Маяк использует правило.", "utf-8")

        vault = KnowledgeVault(self.store, self.settings, self.secrets)
        vault.configure({"folder": str(self.folder)})
        vault.sync()

        scoped = vault.context_for("север", scope="North/")
        self.assertTrue(scoped)
        self.assertTrue(all(item["path"].startswith("North/") for item in scoped))
        self.assertNotIn("South/RULE.md", [item["path"] for item in scoped])

        unscoped = vault.context_for("маяк")
        self.assertTrue(any(item["path"].startswith("South/") for item in unscoped))
        self.assertEqual(vault.context_for("маяк", scope="North/"), [])

    def test_knowledge_tools_respect_conversation_project_scope(self):
        north = self.folder / "North"
        south = self.folder / "South"
        north.mkdir()
        south.mkdir()
        (north / "RULE.md").write_text("# Север\nОбщее слово: правило только для Севера.", "utf-8")
        (south / "RULE.md").write_text("# Маяк\nОбщее слово: правило только для Маяка.", "utf-8")

        vault = KnowledgeVault(self.store, self.settings, self.secrets)
        vault.configure({"folder": str(self.folder)})
        vault.sync()

        with self.store._session() as db:
            db.executescript("""
                CREATE TABLE projects (
                    id TEXT PRIMARY KEY, name TEXT NOT NULL,
                    instructions TEXT NOT NULL DEFAULT '', kb_scope TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
                );
                CREATE TABLE conversations (
                    id TEXT PRIMARY KEY, title TEXT NOT NULL,
                    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, project_id TEXT
                );
            """)
            db.execute("INSERT INTO projects VALUES (?,?,?,?,?,?)",
                       ("p-north", "Север", "", "North", "now", "now"))
            db.execute("INSERT INTO conversations VALUES (?,?,?,?,?)",
                       ("c-north", "Чат Севера", "now", "now", "p-north"))
            db.execute("INSERT INTO conversations VALUES (?,?,?,?,?)",
                       ("c-global", "Общий чат", "now", "now", None))

        tools = ToolBox(self.store, self.settings, vault=vault)
        scoped = tools.run("search_knowledge_base", {"query": "север"}, "c-north")
        self.assertEqual(scoped["status"], "done")
        paths = [item["path"] for item in scoped["result"]["results"]]
        self.assertTrue(paths)
        self.assertTrue(all(path.startswith("North/") for path in paths))

        blocked = tools.run("read_knowledge_document", {"path": "South/RULE.md"}, "c-north")
        self.assertEqual(blocked["status"], "error")
        self.assertIn("за пределами", blocked["error"])

        allowed = tools.run("read_knowledge_document", {"path": "North/RULE.md"}, "c-north")
        self.assertEqual(allowed["status"], "done")
        self.assertIn("Севера", allowed["result"]["content"])

        blocked_search = tools.run("search_knowledge_base", {"query": "маяк"}, "c-north")
        self.assertEqual(blocked_search["status"], "done")
        self.assertEqual(blocked_search["result"]["results"], [])
        self.assertTrue(all("North/" in item for item in blocked_search["result"]["documents"]))

        global_search = tools.run("search_knowledge_base", {"query": "маяк"}, "c-global")
        global_paths = [item["path"] for item in global_search["result"]["results"]]
        self.assertIn("South/RULE.md", global_paths)

        graph = tools.run("get_knowledge_map", {}, "c-north")
        self.assertEqual(graph["status"], "done")
        graph_paths = [item["path"] for item in graph["result"]["nodes"]["sources"]]
        self.assertEqual(graph_paths, ["North/RULE.md"])
        self.assertNotIn("South/RULE.md", graph_paths)

    def test_prepare_synthesis_is_read_only_traceable_and_project_scoped(self):
        north = self.folder / "North"
        south = self.folder / "South"
        north.mkdir()
        south.mkdir()
        (north / "RULE.md").write_text(
            "# Север\\nВ логистике ищи только цифры номера.\\n", "utf-8")
        (south / "RULE.md").write_text(
            "# Маяк\\nВ логистике ищи полный текст заказа.\\n", "utf-8")
        vault = KnowledgeVault(self.store, self.settings, self.secrets)
        vault.configure({"folder": str(self.folder)})
        vault.sync()
        with self.store._session() as db:
            db.executescript("""
                CREATE TABLE projects (
                    id TEXT PRIMARY KEY, name TEXT NOT NULL,
                    instructions TEXT NOT NULL DEFAULT '', kb_scope TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
                );
                CREATE TABLE conversations (
                    id TEXT PRIMARY KEY, title TEXT NOT NULL,
                    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, project_id TEXT
                );
            """)
            db.execute("INSERT INTO projects VALUES (?,?,?,?,?,?)",
                       ("p-north", "Север", "", "North", "now", "now"))
            db.execute("INSERT INTO conversations VALUES (?,?,?,?,?)",
                       ("c-north", "Север", "now", "now", "p-north"))
        vault.save_claims("North/RULE.md", [{
            "source_heading": "Север", "evidence": "В логистике ищи только цифры номера.",
            "subject_key": "inventory.order_lookup", "predicate": "lookup_method",
            "value": "digits_only", "scope": {"project_id": "p-north"},
            "authority": "approved",
        }], project_id="p-north")
        before = vault.list_claims(project_id="p-north")
        packet = vault.prepare_synthesis(
            "логистике номер", project_id="p-north", source_prefix="North",
            context={"project_id": "p-south", "system": "inventory", "version": "2.0"})
        after = vault.list_claims(project_id="p-north")
        self.assertEqual(before, after)
        self.assertTrue(packet["read_only"])
        self.assertEqual(packet["scope"]["project_id"], "p-north")
        self.assertEqual(packet["context_used"]["project_id"], "p-north")
        self.assertEqual(packet["context_used"]["version"], "2.0")
        self.assertEqual(packet["claims"][0]["applicability_assessment"]["status"],
                         "APPLICABLE_IN_PROVIDED_CONTEXT")
        self.assertTrue(packet["documents"])
        self.assertTrue(all(item["path"].startswith("North/") for item in packet["documents"]))
        self.assertEqual(len(packet["claims"]), 1)
        self.assertEqual(packet["claims"][0]["epistemic_status"],
                         "SOURCE_BACKED_CLAIM_NOT_INDEPENDENTLY_VERIFIED")
        self.assertIn("истинность", " ".join(packet["limitations"]))
        self.assertNotIn("South/RULE.md", [item["path"] for item in packet["documents"]])

    def test_prepare_synthesis_rejects_empty_query(self):
        vault = KnowledgeVault(self.store, self.settings, self.secrets)
        with self.assertRaises(KnowledgeBaseError):
            vault.prepare_synthesis("")

    def test_claim_applicability_requires_explicit_context(self):
        vault = KnowledgeVault(self.store, self.settings, self.secrets)
        claim = {
            "scope": {"project_id": "north", "system": "planner", "version": "2.0"},
            "conditions": {"region": "DE", "channel": "web"},
            "valid_from": "2026-01-01", "valid_until": "2026-12-31",
        }
        missing = vault.assess_claim_applicability(claim, {"project_id": "north"})
        self.assertEqual(missing["status"], "INSUFFICIENT_CONTEXT")
        self.assertIn("CONDITION:region", missing["missing"])
        mismatch = vault.assess_claim_applicability(
            claim, {"project_id": "north", "system": "planner", "version": "2.0",
                    "region": "US", "channel": "web", "as_of": "2026-06-01"})
        self.assertEqual(mismatch["status"], "NOT_APPLICABLE")
        matched = vault.assess_claim_applicability(
            claim, {"project_id": "north", "system": "planner", "version": "2.0",
                    "region": "DE", "channel": "web", "as_of": "2026-06-01"})
        self.assertEqual(matched["status"], "APPLICABLE_IN_PROVIDED_CONTEXT")
        expired = vault.assess_claim_applicability(
            claim, {"project_id": "north", "system": "planner", "version": "2.0",
                    "region": "DE", "channel": "web", "as_of": "2027-01-01"})
        self.assertEqual(expired["status"], "NOT_APPLICABLE")
        unknown = vault.assess_claim_applicability({"scope": {}, "conditions": {}}, {})
        self.assertEqual(unknown["status"], "INSUFFICIENT_CONTEXT")
        malformed = vault.assess_claim_applicability(
            {"scope": {"project_id": "north"}, "valid_from": "not-a-date"},
            {"project_id": "north", "as_of": "2026-06-01"})
        self.assertEqual(malformed["status"], "INSUFFICIENT_CONTEXT")
        self.assertIn("VALIDITY:invalid_valid_from", malformed["missing"])
        impossible_date = vault.assess_claim_applicability(
            {"scope": {"project_id": "north"}, "valid_from": "2026-99-99"},
            {"project_id": "north", "as_of": "2026-06-01"})
        self.assertEqual(impossible_date["status"], "INSUFFICIENT_CONTEXT")
        reversed_period = vault.assess_claim_applicability(
            {"scope": {"project_id": "north"}, "valid_from": "2026-12-01",
             "valid_until": "2026-01-01"},
            {"project_id": "north", "as_of": "2026-06-01"})
        self.assertEqual(reversed_period["status"], "INSUFFICIENT_CONTEXT")
        self.assertIn("VALIDITY:reversed_period", reversed_period["missing"])

    def test_claim_relation_distinguishes_conditional_variants(self):
        base = {"claim_id": "a", "subject_key": "inventory.lookup", "predicate": "method",
                "value": "digits", "scope": {"project_id": "north"},
                "conditions": {"channel": "web"}}
        variant = {**base, "claim_id": "b", "value": "full_text",
                   "conditions": {"channel": "store"}}
        relation = KnowledgeVault.classify_claim_relation(base, variant)
        self.assertEqual(relation["relation"], "CONDITIONAL_VARIANTS")
        self.assertIn("EXPLICIT_CONDITION_VALUES_DIFFER", relation["reason_codes"])

    def test_crer_classifies_relations_without_guessing_winners(self):
        vault = KnowledgeVault(self.store, self.settings, self.secrets)
        base = {"claim_id": "a", "source_id": "spec-A", "subject_key": "group.max_members",
                "predicate": "max_members", "value": 12, "scope": {"project_id": "demo", "system": "planner", "version": "2.0"},
                "valid_from": "2026-01-01", "valid_until": "2026-12-31"}
        other = {**base, "claim_id": "b", "source_id": "note-B", "value": 20}
        self.assertEqual(vault.classify_claim_relation(base, other)["relation"], "CONTRADICTS")
        self.assertEqual(vault.classify_claim_relation(base, {**other, "scope": {"project_id": "other"}})["relation"],
                         "SCOPE_DISTINCT")
        self.assertEqual(vault.classify_claim_relation(base, {**other, "valid_from": "2027-01-01",
                         "valid_until": "2027-12-31"})["relation"], "TEMPORALLY_DISTINCT")
        self.assertEqual(vault.classify_claim_relation(base, {**other, "value": 12})["relation"], "DUPLICATES")
        self.assertEqual(vault.classify_claim_relation(base, {**other, "scope": {"project_id": "demo",
                         "system": "planner", "version": "3.0"}})["relation"], "SCOPE_DISTINCT")
        self.assertEqual(vault.classify_claim_relation(base, {**other, "supports": ["a"]})["relation"], "SUPPORTS")
        self.assertEqual(vault.classify_claim_relation(base, {**other, "conditions": {"region": "DE"}})["relation"],
                         "REFINES")
        self.assertEqual(vault.classify_claim_relation(base, {**other, "predicate": "requires_training"})["relation"],
                         "COMPLEMENTS")
        self.assertEqual(vault.classify_claim_relation(base, {**other, "claim_id": "b",
                         "supersedes": ["a"], "supersession_evidence": True})["relation"], "SUPERSEDES")
        self.assertEqual(vault.classify_claim_relation(base, {"claim_id": "x"})["relation"],
                         "INSUFFICIENT_EVIDENCE")

    def test_crer_persists_conflict_case_idempotently_with_provenance_refs(self):
        vault = KnowledgeVault(self.store, self.settings, self.secrets)
        claims = [
            {"claim_id": "claim-A", "source_id": "signed-specification-A",
             "subject_key": "training-group.max_members", "predicate": "max_members", "value": 12,
             "scope": {"project_id": "demo-process", "system": "training-planner", "version": "2.0"},
             "authority": "approved_owner"},
            {"claim_id": "claim-B", "source_id": "participant-note-B",
             "subject_key": "training-group.max_members", "predicate": "max_members", "value": 20,
             "scope": {"project_id": "demo-process", "system": "training-planner", "version": "2.0"},
             "authority": "unconfirmed"},
        ]
        first = vault.reconcile_claims(claims)
        self.assertEqual(first["relations"][0]["relation"], "CONTRADICTS")
        self.assertEqual(len(first["conflicts"]), 1)
        self.assertTrue(first["conflicts"][0]["owner_decision_required"])
        self.assertIn("AUTHORITY_MISMATCH", first["conflicts"][0]["reason_codes"])
        second = vault.reconcile_claims(claims)
        self.assertEqual(second["conflicts"][0]["conflict_id"], first["conflicts"][0]["conflict_id"])
        saved = vault.list_conflict_cases()
        self.assertEqual(len(saved), 1)
        self.assertEqual(saved[0]["resolution"], "UNRESOLVED")
        self.assertEqual(saved[0]["claims"][0]["source_id"], "signed-specification-A")
        self.assertEqual(saved[0]["revision"], 1)

    def test_conflict_owner_decisions_are_audited_and_never_rewrite_claims(self):
        vault = KnowledgeVault(self.store, self.settings, self.secrets)
        claims = [
            {"claim_id": "left", "source_id": "signed-spec", "subject_key": "group.max",
             "predicate": "max", "value": 12, "scope": {"project_id": "demo"}},
            {"claim_id": "right", "source_id": "participant-note", "subject_key": "group.max",
             "predicate": "max", "value": 20, "scope": {"project_id": "demo"}},
        ]
        conflict = vault.reconcile_claims(claims)["conflicts"][0]
        conflict_id = conflict["conflict_id"]

        deferred = vault.decide_conflict_case(conflict_id, "DEFER", "Нужны дополнительные доказательства")
        self.assertTrue(deferred["owner_decision_required"])
        self.assertEqual(deferred["resolution"], "DEFER")

        accepted = vault.decide_conflict_case(conflict_id, "ACCEPT_LEFT", "Подтверждена спецификация", "owner")
        self.assertFalse(accepted["owner_decision_required"])
        self.assertEqual(accepted["resolution"], "ACCEPT_LEFT")
        saved = vault.list_conflict_cases()[0]
        self.assertEqual(saved["claims"], conflict["claims"])
        self.assertEqual(saved["revision"], 3)

        history = vault.conflict_decision_history(conflict_id)
        self.assertEqual([item["decision"] for item in history], ["ACCEPT_LEFT", "DEFER"])
        self.assertEqual(history[0]["note"], "Подтверждена спецификация")

    def test_conflict_owner_decision_rejects_unknown_decision_and_id(self):
        vault = KnowledgeVault(self.store, self.settings, self.secrets)
        with self.assertRaises(KnowledgeBaseError):
            vault.decide_conflict_case("missing", "ACCEPT_LEFT")
        with self.assertRaises(KnowledgeBaseError):
            vault.decide_conflict_case("missing", "PICK_NEWEST")

    def test_github_sync_uses_token_and_reads_markdown_only(self):
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w") as archive:
            archive.writestr("owner-repo-abc/05/NAMING.md", DOC)
            archive.writestr("owner-repo-abc/attachments/a.png", b"x")
        opener = FakeOpener(buffer.getvalue())
        vault = KnowledgeVault(self.store, self.settings, self.secrets, opener=opener)
        vault.configure({"repo": "https://github.com/Owner/Repo.git", "token": "github_pat_" + "a" * 30})
        info = vault.sync()
        self.assertEqual(info["repo"], "Owner/Repo")
        self.assertTrue(info["has_token"])
        self.assertEqual(info["documents"], 1)
        request = opener.requests[0]
        self.assertEqual(request.full_url, "https://api.github.com/repos/Owner/Repo/zipball")
        self.assertTrue(request.get_header("Authorization").startswith("Bearer github_pat_"))

    def test_meaning_search_finds_section_without_shared_words(self):
        class Embedder:
            # "Toy" meanings: dimension 0 = returns/boxes, 1 = logistics, 2 = direct orders.
            def embedding_model(self):
                return "embeddinggemma:latest"

            def embed(self, model, texts):
                out = []
                for text in texts:
                    t = text.casefold()
                    out.append([1.0 if ("возврат" in t or "коробк" in t or "вернул" in t) else 0.0,
                                1.0 if "логист" in t else 0.0, 1.0 if "прям" in t or "asgard" in t else 0.1])
                return out
        extra = "# Возвраты\n## Возвратная коробка\nСмотри обратный поток по штрихкоду коробки.\n"
        (self.folder / "05-Инструкции" / "RETURNS.md").write_text(extra, "utf-8")
        vault = KnowledgeVault(self.store, self.settings, self.secrets, embedder=Embedder())
        vault.configure({"folder": str(self.folder)})
        info = vault.sync()
        self.assertTrue(info["semantic"])
        found = vault.search("клиент вернул посылку, что делать", 2)
        self.assertEqual(found[0]["path"], "05-Инструкции/RETURNS.md")

    def test_background_sync_only_when_configured(self):
        vault = KnowledgeVault(self.store, self.settings, self.secrets)
        vault.start_background_sync()
        self.assertIsNone(vault._sync_thread)

    def test_invalid_configuration_is_rejected(self):
        vault = KnowledgeVault(self.store, self.settings, self.secrets)
        with self.assertRaises(KnowledgeBaseError):
            vault.configure({"repo": "not a repo"})
        with self.assertRaises(KnowledgeBaseError):
            vault.configure({"folder": "/definitely/missing"})
        with self.assertRaises(KnowledgeBaseError):
            vault.sync()

    def test_claim_extraction_requires_exact_source_evidence_and_is_idempotent(self):
        vault = KnowledgeVault(self.store, self.settings, self.secrets)
        vault.configure({"folder": str(self.folder)})
        vault.sync()
        claim = {
            "source_heading": "Наименования товаров › 5. Маршрут B — логистические заказы LO",
            "evidence": "Ищи в логистике только цифры номера.",
            "subject_key": "inventory.order_lookup",
            "predicate": "lookup_method",
            "value": "search_digits_in_logistics",
            "scope": {"project_id": "p-north"},
            "authority": "operational_instruction",
        }
        first = vault.save_claims("05-Инструкции/NAMING.md", [claim], project_id="p-north")
        second = vault.save_claims("05-Инструкции/NAMING.md", [claim], project_id="p-north")
        self.assertEqual(first["saved"], 1)
        self.assertEqual(second["saved"], 1)
        self.assertEqual(len(vault.list_claims(project_id="p-north")), 1)
        self.assertEqual(vault.list_claims(project_id="p-south"), [])
        self.assertEqual(vault.list_claims()[0]["evidence"], claim["evidence"])

        with self.assertRaises(KnowledgeBaseError):
            vault.save_claims("05-Инструкции/NAMING.md", [{**claim, "evidence": "Это придуманный текст"}])
        with self.assertRaises(KnowledgeBaseError):
            vault.save_claims("05-Инструкции/NAMING.md", [{**claim, "source_heading": "Несуществующий раздел"}])
        with self.assertRaises(KnowledgeBaseError):
            vault.save_claims("05-Инструкции/NAMING.md", [{**claim, "scope": {"project_id": "p-south"}}],
                              project_id="p-north")

    def test_agent_claim_save_tool_waits_for_user_approval(self):
        vault = KnowledgeVault(self.store, self.settings, self.secrets)
        vault.configure({"folder": str(self.folder)})
        vault.sync()
        tools = ToolBox(self.store, self.settings, vault=vault)
        with self.store._session() as db:
            db.executescript("""
                CREATE TABLE projects (
                    id TEXT PRIMARY KEY, name TEXT NOT NULL,
                    instructions TEXT NOT NULL DEFAULT '', kb_scope TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
                );
                CREATE TABLE conversations (
                    id TEXT PRIMARY KEY, title TEXT NOT NULL,
                    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, project_id TEXT
                );
            """)
            db.execute("INSERT INTO projects VALUES (?,?,?,?,?,?)",
                       ("p-north", "Север", "", "05-Инструкции", "now", "now"))
            db.execute("INSERT INTO conversations VALUES (?,?,?,?,?)",
                       ("c-north", "Север", "now", "now", "p-north"))
        args = {
            "source_path": "05-Инструкции/NAMING.md",
            "claims": [{
                "source_heading": "Наименования товаров › 5. Маршрут B — логистические заказы LO",
                "evidence": "Ищи в логистике только цифры номера.",
                "subject_key": "inventory.order_lookup", "predicate": "lookup_method",
                "value": "search_digits_in_logistics",
            }],
        }
        pending = tools.run("save_knowledge_claims", args, "c-north")
        self.assertEqual(pending["status"], "pending")
        self.assertEqual(vault.list_claims(), [])
        done = tools.decide(pending["action"]["id"], approve=True)
        self.assertEqual(done["status"], "done")
        self.assertEqual(len(vault.list_claims()), 1)
        listed = tools.run("list_knowledge_claims", {}, "c-north")
        self.assertEqual(listed["status"], "done")
        self.assertEqual(listed["result"]["count"], 1)

    def test_knowledge_map_is_read_only_evidence_backed_and_reports_gaps(self):
        vault = KnowledgeVault(self.store, self.settings, self.secrets)
        vault.configure({"folder": str(self.folder)})
        vault.sync()
        claim = {
            "source_heading": "Наименования товаров › 5. Маршрут B — логистические заказы LO",
            "evidence": "Ищи в логистике только цифры номера.",
            "subject_key": "inventory.order_lookup", "predicate": "lookup_method",
            "value": "search_digits_in_logistics", "scope": {"project_id": "p-north"},
            "authority": "unknown",
        }
        vault.save_claims("05-Инструкции/NAMING.md", [claim], project_id="p-north")
        vault.reconcile_claims([
            {"claim_id": "claim-left", "source_id": "05-Инструкции/NAMING.md",
             "subject_key": "inventory.order_lookup", "predicate": "lookup_method",
             "value": "digits_only", "scope": {"project_id": "p-north"}},
            {"claim_id": "claim-right", "source_id": "05-Инструкции/NAMING.md",
             "subject_key": "inventory.order_lookup", "predicate": "lookup_method",
             "value": "full_text", "scope": {"project_id": "p-north"}},
        ])
        before = vault.list_claims(project_id="p-north")
        graph = vault.knowledge_map(project_id="p-north", source_prefix="05-Инструкции")
        after = vault.list_claims(project_id="p-north")
        self.assertEqual(before, after)
        self.assertTrue(graph["read_only"])
        self.assertEqual(graph["summary"]["sources"], 1)
        self.assertEqual(graph["summary"]["claims"], 1)
        self.assertEqual(graph["summary"]["unmapped_sources"], 0)
        self.assertEqual(graph["summary"]["incomplete_claims"], 1)
        self.assertTrue(any(edge["relation"] == "SUPPORTED_BY" for edge in graph["edges"]))
        self.assertIn("conditions", graph["gaps"]["incomplete_claims"][0]["missing"])
        self.assertIn("validity_period", graph["gaps"]["incomplete_claims"][0]["missing"])

    def test_knowledge_map_project_scope_does_not_expose_other_project_sources(self):
        north = self.folder / "North"
        south = self.folder / "South"
        north.mkdir()
        south.mkdir()
        (north / "RULE.md").write_text("# Север\\nПравило Севера.", "utf-8")
        (south / "RULE.md").write_text("# Маяк\\nПравило Маяка.", "utf-8")
        vault = KnowledgeVault(self.store, self.settings, self.secrets)
        vault.configure({"folder": str(self.folder)})
        vault.sync()
        vault.save_claims("North/RULE.md", [{
            "source_heading": "Север", "evidence": "Правило Севера.",
            "subject_key": "north.rule", "predicate": "rule", "value": "north",
            "scope": {"project_id": "p-north"},
        }], project_id="p-north")
        graph = vault.knowledge_map(project_id="p-north")
        self.assertEqual([item["path"] for item in graph["nodes"]["sources"]], ["North/RULE.md"])
        self.assertNotIn("South/RULE.md", [item["path"] for item in graph["nodes"]["sources"]])

    def test_conflict_review_tool_is_project_scoped_and_decision_requires_confirmation(self):
        vault = KnowledgeVault(self.store, self.settings, self.secrets)
        vault.reconcile_claims([
            {"claim_id": "north-a", "source_id": "North/spec.md", "subject_key": "group.max",
             "predicate": "max", "value": 12, "scope": {"project_id": "p-north"}},
            {"claim_id": "north-b", "source_id": "North/note.md", "subject_key": "group.max",
             "predicate": "max", "value": 20, "scope": {"project_id": "p-north"}},
            {"claim_id": "south-a", "source_id": "South/spec.md", "subject_key": "group.max",
             "predicate": "max", "value": 8, "scope": {"project_id": "p-south"}},
            {"claim_id": "south-b", "source_id": "South/note.md", "subject_key": "group.max",
             "predicate": "max", "value": 16, "scope": {"project_id": "p-south"}},
        ])
        with self.store._session() as db:
            db.executescript("""
                CREATE TABLE projects (
                    id TEXT PRIMARY KEY, name TEXT NOT NULL,
                    instructions TEXT NOT NULL DEFAULT '', kb_scope TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
                );
                CREATE TABLE conversations (
                    id TEXT PRIMARY KEY, title TEXT NOT NULL,
                    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, project_id TEXT
                );
            """)
            db.execute("INSERT INTO projects VALUES (?,?,?,?,?,?)",
                       ("p-north", "Север", "", "North", "now", "now"))
            db.execute("INSERT INTO conversations VALUES (?,?,?,?,?)",
                       ("c-north", "Чат Севера", "now", "now", "p-north"))
        tools = ToolBox(self.store, self.settings, vault=vault)
        listed = tools.run("list_knowledge_conflicts", {}, "c-north")
        self.assertEqual(listed["status"], "done")
        self.assertEqual(len(listed["result"]["cases"]), 1)
        self.assertEqual(listed["result"]["cases"][0]["scope"]["project_id"], "p-north")

        conflict_id = listed["result"]["cases"][0]["conflict_id"]
        pending = tools.run("decide_knowledge_conflict",
                            {"conflict_id": conflict_id, "decision": "ACCEPT_LEFT",
                             "note": "Проверено владельцем"}, "c-north")
        self.assertEqual(pending["status"], "pending")
        self.assertEqual(vault.list_conflict_cases()[0]["resolution"], "UNRESOLVED")
        completed = tools.decide(pending["action"]["id"], approve=True)
        self.assertEqual(completed["status"], "done")
        self.assertEqual(vault.list_conflict_cases()[0]["resolution"], "ACCEPT_LEFT")

    def test_tools_search_and_open_documents(self):
        vault = KnowledgeVault(self.store, self.settings, self.secrets)
        vault.configure({"folder": str(self.folder)})
        vault.sync()
        tools = ToolBox(self.store, self.settings, vault=vault)
        found = tools.run("search_knowledge_base", {"query": "логистические заказы LO"}, "c1")
        self.assertEqual(found["status"], "done")
        self.assertTrue(found["result"]["results"])
        doc = tools.run("read_knowledge_document", {"path": "NAMING", "section": "5.1"}, "c1")
        self.assertIn("допущение", doc["result"]["content"])
        missing = tools.run("read_knowledge_document", {"path": "nope"}, "c1")
        self.assertEqual(missing["status"], "error")


if __name__ == "__main__":
    unittest.main()


class EmptyVaultToolTests(unittest.TestCase):
    def test_empty_knowledge_base_is_reported_plainly(self):
        with tempfile.TemporaryDirectory() as folder:
            store = TaskStore(Path(folder) / "db.sqlite3")
            settings = SettingsStore(store)
            tools = ToolBox(store, settings, vault=KnowledgeVault(store, settings, MemorySecretStore()))
            outcome = tools.run("search_knowledge_base", {"query": "наименования"}, "c1")
            self.assertEqual(outcome["status"], "error")
            self.assertIn("Подключите базу знаний", outcome["error"])


class UpdateDocumentTests(unittest.TestCase):
    def test_edit_markdown_append_and_replace(self):
        from malenia.kb import _edit_markdown
        doc = "# Доc\n## Раздел A\nстарое\n\n## Раздел B\nb\n"
        appended = _edit_markdown(doc, "новое правило", "Раздел A", "append")
        self.assertIn("старое\n\nновое правило\n\n## Раздел B", appended)
        replaced = _edit_markdown(doc, "только новое", "раздел a", "replace")
        self.assertNotIn("старое", replaced)
        self.assertIn("## Раздел B", replaced)
        self.assertIn("## Новый\n\nтекст", _edit_markdown(doc, "текст", "Новый", "append"))

    def test_folder_update_saves_and_reindexes(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "vault").mkdir()
            (root / "vault" / "A.md").write_text("# Статусы\n## Исключения\nпока нет\n", "utf-8")
            store = TaskStore(root / "db.sqlite3")
            settings = SettingsStore(store)
            vault = KnowledgeVault(store, settings, MemorySecretStore())
            vault.configure({"folder": str(root / "vault")})
            vault.sync()
            vault.update_document("A.md", "Утилизирован — оставлять человеку.", "Исключения")
            self.assertIn("Утилизирован", (root / "vault" / "A.md").read_text("utf-8"))
            self.assertEqual(vault.search("утилизирован", 1)[0]["path"], "A.md")
            with self.assertRaises(KnowledgeBaseError):
                vault.update_document("../x.md", "t")

    def test_github_update_requires_write_token_and_puts_file(self):
        import base64, json as _json
        from urllib.error import HTTPError

        class Opener:
            def __init__(self):
                self.requests = []

            def open(self, request, timeout=0):
                self.requests.append(request)
                if request.get_method() == "GET" and "/contents/" in request.full_url:
                    return FakeResponse(_json.dumps({"sha": "abc", "content": base64.b64encode("# T\n".encode()).decode()}).encode())
                if request.get_method() == "PUT":
                    return FakeResponse(b"{}")
                raise HTTPError(request.full_url, 500, "x", {}, None)

        with tempfile.TemporaryDirectory() as folder:
            store = TaskStore(Path(folder) / "db.sqlite3")
            settings = SettingsStore(store)
            secrets = MemorySecretStore()
            opener = Opener()
            vault = KnowledgeVault(store, settings, secrets, opener=opener)
            vault.configure({"repo": "Owner/Repo"})
            with self.assertRaises(KnowledgeBaseError):
                vault.update_document("05/T.md", "текст")
            vault.configure({"token": "github_pat_" + "b" * 30})
            vault.update_document("05/T.md", "новое", "Раздел")
            put = next(r for r in opener.requests if r.get_method() == "PUT")
            body = _json.loads(put.data)
            self.assertEqual(body["sha"], "abc")
            self.assertIn("новое", base64.b64decode(body["content"]).decode())
