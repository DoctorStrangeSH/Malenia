"""Malenia's knowledge base: the user's Markdown notes (Obsidian vault or a
GitHub repository such as Malenia_Knowledge_Base), indexed for retrieval.

Documents are split by headings into sections and searched with SQLite FTS5
(prefix matching works reasonably for Russian word forms). Relevant sections
are given to the model automatically, and the model can open whole documents
with tools, so instructions are understood in context rather than replayed.
"""
from __future__ import annotations

import hashlib
import io
import json
import math
import re
from array import array
import threading
import time
import zipfile
from datetime import date
from pathlib import Path
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.request import Request, build_opener

from .store import TaskStore, _now

MAX_DOC = 400_000
MAX_DOCS = 3000
CHUNK = 1800
REPO = re.compile(r"^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$")
SKIP_DIRS = {".git", ".obsidian", ".trash", "node_modules", ".github"}


class KnowledgeBaseError(Exception):
    pass


def _frontmatter(text: str) -> tuple[dict[str, str], str]:
    match = re.match(r"^---\s*\n(.*?)\n---\s*\n", text, re.S)
    if not match:
        return {}, text
    meta = {}
    for line in match.group(1).splitlines():
        key, sep, value = line.partition(":")
        if sep and re.fullmatch(r"[A-Za-z_][\w-]*", key.strip()):
            meta[key.strip()] = value.strip().strip('"').strip("'")
    return meta, text[match.end():]


def split_sections(text: str, title: str) -> list[tuple[str, str]]:
    """[(heading path, content)] with long sections cut on paragraph borders."""
    sections: list[tuple[str, str]] = []
    path: list[str] = []
    buffer: list[str] = []
    in_code = False

    def flush():
        content = "\n".join(buffer).strip()
        buffer.clear()
        if not content:
            return
        heading = " › ".join([title] + path) if path else title
        while len(content) > CHUNK:
            cut = content.rfind("\n\n", 0, CHUNK)
            cut = cut if cut > CHUNK // 3 else CHUNK
            sections.append((heading, content[:cut].strip()))
            content = content[cut:].strip()
        if content:
            sections.append((heading, content))

    for line in text.splitlines():
        if line.strip().startswith("```"):
            in_code = not in_code
        heading = None if in_code else re.match(r"^(#{1,4})\s+(.+?)\s*#*$", line)
        if heading:
            flush()
            level = len(heading.group(1))
            # "#" is the document title; "##" starts path[0], "###" path[1]...
            del path[max(0, level - 2):]
            if level > 1:
                path.append(heading.group(2).strip())
        else:
            buffer.append(line)
    flush()
    return sections


# Work identifiers say a lot about which procedure applies.
ID_HINTS = [
    (re.compile(r"\blaas-?\d", re.I), "laas логистические"),
    (re.compile(r"\blo-?\d", re.I), "lo логистические маршрут"),
    (re.compile(r"\b(voz|pvz|fsn)_", re.I), "возвратные обратный поток коробки"),
    (re.compile(r"(?<![\w-])\d{10,12}\b"), "прямой цифровой заказ"),
]


def _fts_query(text: str) -> str:
    text = text + " " + " ".join(hint for pattern, hint in ID_HINTS if pattern.search(text))
    words = [w for w in re.findall(r"[\w-]{2,}", text.casefold()) if not w.isdigit() or len(w) >= 4]
    words = [part for w in words for part in w.split("-") if len(part) >= 2]
    terms = []
    for word in dict.fromkeys(words):
        word = word.replace('"', "")
        stem = word[:6] if len(word) > 7 and not re.search(r"\d", word) else word
        terms.append(f'"{stem}"*')
    return " OR ".join(terms[:24])


class KnowledgeVault:
    def __init__(self, store: TaskStore, settings, secrets=None, opener=None, embedder=None):
        # embedder: object with embedding_model() -> str | None and embed(model, texts) -> vectors
        self.embedder = embedder
        self.store = store
        self.settings = settings
        self.secrets = secrets
        self.opener = opener or build_opener()
        self._lock = threading.Lock()
        self._sync_thread: threading.Thread | None = None
        self.status: dict[str, Any] = {"state": "idle", "error": None}
        with store._session() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS kb_docs (
                    path TEXT PRIMARY KEY, title TEXT NOT NULL, type TEXT, status TEXT,
                    tags TEXT, body TEXT NOT NULL, updated_at TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS kb_vectors (chunk INTEGER PRIMARY KEY, vector BLOB NOT NULL);
                CREATE VIRTUAL TABLE IF NOT EXISTS kb_chunks USING fts5(
                    path UNINDEXED, heading, content, tokenize='unicode61 remove_diacritics 2');
                CREATE TABLE IF NOT EXISTS kb_claims (
                    claim_id TEXT PRIMARY KEY,
                    source_id TEXT NOT NULL,
                    source_heading TEXT NOT NULL,
                    evidence TEXT NOT NULL,
                    subject_key TEXT NOT NULL,
                    predicate TEXT NOT NULL,
                    value_json TEXT NOT NULL,
                    conditions_json TEXT NOT NULL,
                    scope_json TEXT NOT NULL,
                    valid_from TEXT,
                    valid_until TEXT,
                    authority TEXT NOT NULL DEFAULT 'unknown',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_kb_claims_source ON kb_claims(source_id);
                CREATE INDEX IF NOT EXISTS idx_kb_claims_subject ON kb_claims(subject_key);
                CREATE TABLE IF NOT EXISTS kb_conflicts (
                    conflict_id TEXT PRIMARY KEY,
                    fingerprint TEXT NOT NULL UNIQUE,
                    subject_key TEXT NOT NULL,
                    scope_json TEXT NOT NULL,
                    claims_json TEXT NOT NULL,
                    relation TEXT NOT NULL,
                    resolution TEXT NOT NULL DEFAULT 'UNRESOLVED',
                    reason_codes_json TEXT NOT NULL,
                    owner_decision_required INTEGER NOT NULL DEFAULT 1,
                    revision INTEGER NOT NULL DEFAULT 1,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS kb_conflict_history (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    conflict_id TEXT NOT NULL,
                    revision INTEGER NOT NULL,
                    snapshot_json TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    UNIQUE(conflict_id, revision)
                );
                CREATE TABLE IF NOT EXISTS kb_conflict_decisions (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    conflict_id TEXT NOT NULL,
                    revision INTEGER NOT NULL,
                    decision TEXT NOT NULL,
                    note TEXT NOT NULL DEFAULT '',
                    actor TEXT NOT NULL DEFAULT 'owner',
                    created_at TEXT NOT NULL
                );
            """)

    # ---- claim relations and conflict cases ----------------------------
    RELATIONS = {
        "SUPPORTS", "COMPLEMENTS", "REFINES", "CONTRADICTS", "SUPERSEDES",
        "TEMPORALLY_DISTINCT", "SCOPE_DISTINCT", "DUPLICATES", "INSUFFICIENT_EVIDENCE",
    }

    @staticmethod
    def assess_claim_applicability(claim: dict, context: dict | None = None) -> dict:
        """Assess only explicit scope/condition matches; missing or malformed metadata is never a match."""
        if not isinstance(claim, dict):
            return {"status": "INSUFFICIENT_CONTEXT", "reason_codes": ["CLAIM_NOT_OBJECT"],
                    "matched": [], "missing": [], "mismatched": []}
        context = context if isinstance(context, dict) else {}
        raw_scope, raw_conditions = claim.get("scope"), claim.get("conditions")
        scope = raw_scope if isinstance(raw_scope, dict) else {}
        conditions = raw_conditions if isinstance(raw_conditions, dict) else {}
        matched, missing, mismatched = [], [], []
        if raw_scope not in (None, {}) and not isinstance(raw_scope, dict):
            missing.append("SCOPE:unreadable")
        if raw_conditions not in (None, {}) and not isinstance(raw_conditions, dict):
            missing.append("CONDITION:unreadable")
        if not scope and not conditions and not claim.get("valid_from") and not claim.get("valid_until"):
            missing.append("APPLICABILITY:no_declared_scope_or_conditions")
        for source, target, prefix in ((scope, context, "SCOPE"), (conditions, context, "CONDITION")):
            for key, expected in source.items():
                if key not in target or target.get(key) in (None, ""):
                    missing.append(f"{prefix}:{key}")
                elif target.get(key) != expected:
                    mismatched.append(f"{prefix}:{key}")
                else:
                    matched.append(f"{prefix}:{key}")
        start, end = claim.get("valid_from"), claim.get("valid_until")
        as_of = context.get("as_of")
        def valid_iso_date(value):
            if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
                return False
            try:
                date.fromisoformat(value)
                return True
            except ValueError:
                return False

        if start and not valid_iso_date(start):
            missing.append("VALIDITY:invalid_valid_from")
        if end and not valid_iso_date(end):
            missing.append("VALIDITY:invalid_valid_until")
        if start and end and valid_iso_date(start) and valid_iso_date(end) and start > end:
            missing.append("VALIDITY:reversed_period")
        if (start or end) and not as_of:
            missing.append("VALIDITY:as_of")
        elif as_of and not valid_iso_date(as_of):
            missing.append("VALIDITY:invalid_as_of")
        elif as_of and ((start and str(as_of) < str(start)) or (end and str(as_of) > str(end))):
            mismatched.append("VALIDITY:as_of")
        elif as_of and (start or end):
            matched.append("VALIDITY:as_of")
        if mismatched:
            status = "NOT_APPLICABLE"
            reasons = ["EXPLICIT_CONTEXT_MISMATCH"]
        elif missing:
            status = "INSUFFICIENT_CONTEXT"
            reasons = ["REQUIRED_CONTEXT_OR_APPLICABILITY_METADATA_MISSING"]
        else:
            status = "APPLICABLE_IN_PROVIDED_CONTEXT"
            reasons = ["ALL_DECLARED_SCOPE_AND_CONDITIONS_MATCH"]
        return {"status": status, "reason_codes": reasons,
                "matched": matched, "missing": missing, "mismatched": mismatched}

    @staticmethod
    def classify_claim_relation(left: dict, right: dict) -> dict:
        """Classify two normalized claims conservatively; never infer authority from recency."""
        if not isinstance(left, dict) or not isinstance(right, dict):
            return {"relation": "INSUFFICIENT_EVIDENCE", "reason_codes": ["CLAIM_NOT_OBJECT"]}
        a, b = left, right
        subject_a, subject_b = str(a.get("subject_key") or "").strip(), str(b.get("subject_key") or "").strip()
        predicate_a, predicate_b = str(a.get("predicate") or "").strip(), str(b.get("predicate") or "").strip()
        if not subject_a or not subject_b or not predicate_a or not predicate_b:
            return {"relation": "INSUFFICIENT_EVIDENCE", "reason_codes": ["SUBJECT_OR_PREDICATE_UNKNOWN"]}
        if subject_a != subject_b:
            return {"relation": "INSUFFICIENT_EVIDENCE", "reason_codes": ["DIFFERENT_SUBJECTS"]}

        scope_a = a.get("scope") if isinstance(a.get("scope"), dict) else {}
        scope_b = b.get("scope") if isinstance(b.get("scope"), dict) else {}
        for field in ("project_id", "process", "system", "environment", "version"):
            va, vb = scope_a.get(field), scope_b.get(field)
            if va not in (None, "") and vb not in (None, "") and str(va) != str(vb):
                return {"relation": "SCOPE_DISTINCT", "reason_codes": [f"SCOPE_DIFFERS_{field.upper()}"]}

        start_a, end_a = a.get("valid_from"), a.get("valid_until")
        start_b, end_b = b.get("valid_from"), b.get("valid_until")
        if (end_a and start_b and str(end_a) < str(start_b)) or (end_b and start_a and str(end_b) < str(start_a)):
            return {"relation": "TEMPORALLY_DISTINCT", "reason_codes": ["VALIDITY_PERIODS_DO_NOT_OVERLAP"]}

        aid, bid = str(a.get("claim_id") or ""), str(b.get("claim_id") or "")
        if aid and aid in (b.get("supersedes") or []) and b.get("supersession_evidence"):
            return {"relation": "SUPERSEDES", "reason_codes": ["EXPLICIT_SUPERSESSION_EVIDENCE"]}
        if bid and bid in (a.get("supersedes") or []) and a.get("supersession_evidence"):
            return {"relation": "SUPERSEDES", "reason_codes": ["EXPLICIT_SUPERSESSION_EVIDENCE"]}

        if predicate_a != predicate_b:
            return {"relation": "COMPLEMENTS", "reason_codes": ["DIFFERENT_PREDICATES_SAME_SUBJECT"]}

        conditions_a = a.get("conditions")
        conditions_b = b.get("conditions")
        if conditions_a and conditions_b and conditions_a != conditions_b:
            if isinstance(conditions_a, dict) and isinstance(conditions_b, dict):
                keys_a, keys_b = set(conditions_a), set(conditions_b)
                if keys_a < keys_b and all(conditions_a[k] == conditions_b[k] for k in keys_a):
                    return {"relation": "REFINES", "reason_codes": ["RIGHT_HAS_MORE_SPECIFIC_CONDITIONS"],
                            "more_specific_claim": "right"}
                if keys_b < keys_a and all(conditions_b[k] == conditions_a[k] for k in keys_b):
                    return {"relation": "REFINES", "reason_codes": ["LEFT_HAS_MORE_SPECIFIC_CONDITIONS"],
                            "more_specific_claim": "left"}
                shared = keys_a & keys_b
                if shared and any(conditions_a[key] != conditions_b[key] for key in shared):
                    return {"relation": "CONDITIONAL_VARIANTS",
                            "reason_codes": ["EXPLICIT_CONDITION_VALUES_DIFFER"],
                            "note": "Утверждения могут относиться к разным контекстам; требуется контекст запроса."}
            return {"relation": "INSUFFICIENT_EVIDENCE", "reason_codes": ["CONDITIONS_NOT_COMPARABLE"]}
        if (bool(conditions_a) != bool(conditions_b)):
            return {"relation": "REFINES", "reason_codes": ["ONE_CLAIM_HAS_EXPLICIT_CONDITIONS"],
                    "more_specific_claim": "left" if conditions_a else "right"}

        supports_a = a.get("supports") or []
        supports_b = b.get("supports") or []
        if (aid and aid in supports_b) or (bid and bid in supports_a):
            return {"relation": "SUPPORTS", "reason_codes": ["EXPLICIT_SUPPORT_REFERENCE"]}
        value_a, value_b = a.get("value"), b.get("value")
        if value_a is None or value_b is None:
            return {"relation": "INSUFFICIENT_EVIDENCE", "reason_codes": ["CLAIM_VALUE_UNKNOWN"]}
        if value_a == value_b:
            return {"relation": "DUPLICATES", "reason_codes": ["SAME_SUBJECT_PREDICATE_VALUE"]}
        return {"relation": "CONTRADICTS", "reason_codes": ["SAME_SCOPE_DIFFERENT_VALUE"]}

    def reconcile_claims(self, claims: list[dict]) -> dict:
        """Classify claim pairs and persist only genuine unresolved contradictions."""
        if not isinstance(claims, list) or len(claims) > 200:
            raise KnowledgeBaseError("Ожидается список не более чем из 200 утверждений")
        normalized = []
        for claim in claims:
            if not isinstance(claim, dict):
                continue
            source_id = str(claim.get("source_id") or claim.get("path") or "")[:300]
            claim_id = str(claim.get("claim_id") or "")[:120]
            if not claim_id:
                identity = {"source_id": source_id, "subject_key": claim.get("subject_key"),
                            "predicate": claim.get("predicate"), "value": claim.get("value")}
                claim_id = "claim-" + hashlib.sha256(
                    json.dumps(identity, ensure_ascii=False, sort_keys=True, default=str).encode()
                ).hexdigest()[:20]
            normalized.append({
                "claim_id": claim_id,
                "source_id": source_id,
                "subject_key": str(claim.get("subject_key") or "")[:300],
                "predicate": str(claim.get("predicate") or "")[:120],
                "value": claim.get("value"),
                "conditions": claim.get("conditions"),
                "scope": claim.get("scope") if isinstance(claim.get("scope"), dict) else {},
                "valid_from": claim.get("valid_from"),
                "valid_until": claim.get("valid_until"),
                "authority": str(claim.get("authority") or "unknown")[:80],
                "supersedes": claim.get("supersedes") if isinstance(claim.get("supersedes"), list) else [],
                "supersession_evidence": bool(claim.get("supersession_evidence")),
                "supports": claim.get("supports") if isinstance(claim.get("supports"), list) else [],
            })
        relations, conflicts = [], []
        for index, left in enumerate(normalized):
            for right in normalized[index + 1:]:
                result = self.classify_claim_relation(left, right)
                relation = {"left_claim_id": left["claim_id"], "right_claim_id": right["claim_id"], **result}
                relations.append(relation)
                if result["relation"] != "CONTRADICTS":
                    continue
                # Store references and metadata only; never duplicate full source text.
                scope = left["scope"]
                pair = sorted((left["claim_id"] or left["source_id"], right["claim_id"] or right["source_id"]))
                fingerprint_data = {"subject_key": left["subject_key"], "scope": scope, "claims": pair}
                fingerprint = hashlib.sha256(json.dumps(fingerprint_data, ensure_ascii=False, sort_keys=True).encode()).hexdigest()
                conflict_id = "conflict-" + fingerprint[:24]
                reason_codes = list(result["reason_codes"])
                if left["authority"] != right["authority"]:
                    reason_codes.append("AUTHORITY_MISMATCH")
                case = {
                    "conflict_id": conflict_id, "subject_key": left["subject_key"], "scope": scope,
                    "claims": sorted(
                    [{"claim_id": item["claim_id"], "source_id": item["source_id"],
                      "authority": item["authority"], "validity": {
                          "valid_from": item["valid_from"], "valid_until": item["valid_until"]}}
                     for item in (left, right)],
                    key=lambda item: item["claim_id"]),
                    "relation": "CONTRADICTS", "resolution": "UNRESOLVED",
                    "reason_codes": sorted(set(reason_codes)), "owner_decision_required": True,
                }
                self._save_conflict_case(case, fingerprint)
                conflicts.append(case)
        return {"relations": relations, "conflicts": conflicts}

    def save_claims(self, source_path: str, claims: list[dict], project_id: str | None = None) -> dict:
        """Persist extracted claims only when every claim is traceable to indexed source text."""
        source_path = str(source_path or "").strip()
        if not source_path or not isinstance(claims, list) or not claims or len(claims) > 100:
            raise KnowledgeBaseError("Укажите источник и от 1 до 100 утверждений")
        with self.store._session() as db:
            source = db.execute("SELECT title, body FROM kb_docs WHERE path=?", (source_path,)).fetchone()
            if source is None:
                raise KnowledgeBaseError("Источник отсутствует в текущем индексе базы знаний")
            body = source["body"]
            normalized = []
            for item in claims:
                if not isinstance(item, dict):
                    raise KnowledgeBaseError("Каждое утверждение должно быть объектом")
                heading = str(item.get("source_heading") or "").strip()[:300]
                evidence = str(item.get("evidence") or "").strip()[:2000]
                subject = str(item.get("subject_key") or "").strip()[:300]
                predicate = str(item.get("predicate") or "").strip()[:120]
                if not heading or not evidence or evidence not in body or not subject or not predicate or "value" not in item:
                    raise KnowledgeBaseError("Утверждение отклонено: нужны заголовок, точная цитата из источника, объект, признак и значение")
                if not any(heading.casefold() in h.casefold() for h, _ in split_sections(body, source["title"])):
                    raise KnowledgeBaseError("Заголовок утверждения не найден в исходном документе")
                scope = item.get("scope") if isinstance(item.get("scope"), dict) else {}
                if project_id:
                    supplied = scope.get("project_id")
                    if supplied not in (None, "", project_id):
                        raise KnowledgeBaseError("Утверждение относится к другому проекту")
                    scope = {**scope, "project_id": project_id}
                identity = {"source": source_path, "heading": heading, "evidence": evidence,
                            "subject": subject, "predicate": predicate, "value": item.get("value"), "scope": scope}
                claim_id = "claim-" + hashlib.sha256(
                    json.dumps(identity, ensure_ascii=False, sort_keys=True, default=str).encode()
                ).hexdigest()[:24]
                normalized.append({
                    "claim_id": claim_id, "source_id": source_path, "source_heading": heading,
                    "evidence": evidence, "subject_key": subject, "predicate": predicate,
                    "value": item.get("value"), "conditions": item.get("conditions"),
                    "scope": scope, "valid_from": item.get("valid_from"),
                    "valid_until": item.get("valid_until"), "authority": str(item.get("authority") or "unknown")[:80],
                })
            now = _now()
            for claim in normalized:
                db.execute(
                    """INSERT INTO kb_claims
                    (claim_id,source_id,source_heading,evidence,subject_key,predicate,value_json,
                     conditions_json,scope_json,valid_from,valid_until,authority,created_at,updated_at)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                    ON CONFLICT(claim_id) DO UPDATE SET
                    source_heading=excluded.source_heading,evidence=excluded.evidence,
                    value_json=excluded.value_json,conditions_json=excluded.conditions_json,
                    scope_json=excluded.scope_json,valid_from=excluded.valid_from,
                    valid_until=excluded.valid_until,authority=excluded.authority,updated_at=excluded.updated_at""",
                    (claim["claim_id"], claim["source_id"], claim["source_heading"], claim["evidence"],
                     claim["subject_key"], claim["predicate"], json.dumps(claim["value"], ensure_ascii=False),
                     json.dumps(claim["conditions"], ensure_ascii=False), json.dumps(claim["scope"], ensure_ascii=False, sort_keys=True),
                     claim["valid_from"], claim["valid_until"], claim["authority"], now, now))
        # Reconcile claims in the same project scope only; source documents remain untouched.
        existing = self.list_claims(project_id=project_id, limit=200)
        reconciliation = self.reconcile_claims(existing)
        return {"saved": len(normalized), "claims": normalized, "reconciliation": reconciliation}

    def list_claims(self, project_id: str | None = None, limit: int = 200) -> list[dict]:
        limit = max(1, min(int(limit), 500))
        with self.store._session() as db:
            rows = db.execute("SELECT * FROM kb_claims ORDER BY updated_at DESC LIMIT ?", (limit,)).fetchall()
        claims = []
        for row in rows:
            scope = json.loads(row["scope_json"])
            if project_id and scope.get("project_id") != project_id:
                continue
            claims.append({
                "claim_id": row["claim_id"], "source_id": row["source_id"],
                "source_heading": row["source_heading"], "evidence": row["evidence"],
                "subject_key": row["subject_key"], "predicate": row["predicate"],
                "value": json.loads(row["value_json"]), "conditions": json.loads(row["conditions_json"]),
                "scope": scope, "valid_from": row["valid_from"], "valid_until": row["valid_until"],
                "authority": row["authority"],
            })
        return claims

    def prepare_synthesis(self, query: str, project_id: str | None = None,
                          source_prefix: str | None = None, limit: int = 8,
                          context: dict | None = None) -> dict:
        """Prepare a read-only, source-traceable synthesis packet; never generate or save conclusions."""
        query = str(query or "").strip()
        if not query:
            raise KnowledgeBaseError("Укажите вопрос или тему для синтеза")
        limit = max(1, min(int(limit), 12))
        prefix = str(source_prefix or "").strip().strip("/")
        # Context is supplied by the agent from the current request/conversation.
        # Keep it bounded and scalar-only; the active project always overrides model input.
        raw_context = context if isinstance(context, dict) else {}
        context_used = {}
        for key, value in list(raw_context.items())[:24]:
            key = str(key).strip()[:80]
            if not key or key == "project_id" or value is None:
                continue
            if isinstance(value, (str, int, float, bool)):
                context_used[key] = str(value)[:200] if isinstance(value, str) else value
        if project_id:
            context_used["project_id"] = project_id
        found = self.search(query, limit=limit, scope=(prefix + "/") if prefix else None)
        project_claims = self.list_claims(project_id=project_id, limit=500)
        if prefix:
            project_claims = [claim for claim in project_claims
                              if claim["source_id"] == prefix or claim["source_id"].startswith(prefix + "/")]
        if project_id and not prefix:
            # Without an explicit project folder, only paths already anchored by this project's claims are safe.
            allowed_paths = {claim["source_id"] for claim in project_claims}
            found = [item for item in found if item.get("path") in allowed_paths]
        documents = []
        seen_paths = set()
        for item in found:
            path = str(item.get("path") or "")
            if not path or path in seen_paths:
                continue
            seen_paths.add(path)
            documents.append({
                "path": path, "heading": str(item.get("heading") or ""),
                "excerpt": str(item.get("content") or "")[:1800],
                "evidence_status": "SOURCE_EXCERPT_NOT_STRUCTURED_CLAIM",
            })
        claims = [claim for claim in project_claims if claim["source_id"] in seen_paths]
        claim_ids = {claim["claim_id"] for claim in claims}
        claim_items = []
        for claim in claims[:100]:
            missing = []
            if not claim["conditions"]:
                missing.append("conditions")
            if not claim["valid_from"] and not claim["valid_until"]:
                missing.append("validity_period")
            if claim["authority"] in ("", "unknown"):
                missing.append("authority")
            claim_items.append({
                **claim,
                "epistemic_status": "SOURCE_BACKED_CLAIM_NOT_INDEPENDENTLY_VERIFIED",
                "missing_context": missing,
                "applicability_assessment": self.assess_claim_applicability(
                    claim, context_used),
            })
        cases = self.list_conflict_cases(limit=200)
        if project_id:
            cases = [case for case in cases if case.get("scope", {}).get("project_id") == project_id]
        if prefix:
            cases = [case for case in cases if all(
                str(item.get("source_id") or "") == prefix or
                str(item.get("source_id") or "").startswith(prefix + "/")
                for item in case.get("claims", [])
            )]
        relevant_conflicts = []
        for case in cases:
            ids = {str(item.get("claim_id") or "") for item in case.get("claims", [])}
            if ids.intersection(claim_ids):
                relevant_conflicts.append(case)
        relations = []
        for index, left in enumerate(claims):
            for right in claims[index + 1:]:
                if left["scope"] != right["scope"]:
                    continue
                relation = self.classify_claim_relation(left, right)
                relations.append({
                    "left_claim_id": left["claim_id"], "right_claim_id": right["claim_id"],
                    **relation,
                })
                if len(relations) >= 100:
                    break
            if len(relations) >= 100:
                break
        return {
            "read_only": True,
            "query": query,
            "scope": {"project_id": project_id, "source_prefix": prefix or None},
            "context_used": context_used,
            "documents": documents,
            "claims": claim_items,
            "relations": relations,
            "ambiguity_summary": {
                "conditional_variants": sum(1 for item in relations if item.get("relation") == "CONDITIONAL_VARIANTS"),
                "refinements": sum(1 for item in relations if item.get("relation") == "REFINES"),
                "insufficient_evidence": sum(1 for item in relations if item.get("relation") == "INSUFFICIENT_EVIDENCE"),
                "scope_distinct": sum(1 for item in relations if item.get("relation") == "SCOPE_DISTINCT"),
                "temporally_distinct": sum(1 for item in relations if item.get("relation") == "TEMPORALLY_DISTINCT"),
            },
            "conflicts": relevant_conflicts,
            "synthesis_guidance": {
                "facts": "Не объявляй содержание источника объективно подтверждённым фактом; цитируй его как утверждение конкретного источника.",
                "rules": "Называй правило действующим только при наличии подтверждения области и периода применимости.",
                "inferences": "Отделяй логический вывод от исходных утверждений и перечисляй посылки.",
                "hypotheses": "Помечай неподтверждённые объяснения как гипотезы.",
                "unknowns": "Если источников недостаточно, явно укажи неизвестное и не заполняй пробелы догадками.",
                "conflicts": "Не выбирай победителя автоматически; используй только зарегистрированное решение владельца.",
            },
            "coverage": {
                "documents": len(documents), "structured_claims": len(claim_items),
                "relations": len(relations), "conflicts": len(relevant_conflicts),
                "has_unstructured_sources": any(not any(c["source_id"] == d["path"] for c in claims)
                                                 for d in documents),
            },
            "limitations": [
                "Пакет содержит только найденные фрагменты и сохранённые утверждения; это не полный пересказ всех документов.",
                "Точные цитаты подтверждают наличие формулировки в источнике, но не истинность утверждения.",
                "Применимость по времени и условиям нельзя установить, если эти метаданные отсутствуют.",
                "Пакет не изменяет документы, утверждения или решения по конфликтам.",
            ],
        }

    def knowledge_map(self, project_id: str | None = None, source_prefix: str | None = None,
                     limit: int = 200) -> dict:
        """Build a read-only, evidence-backed graph from indexed sources and saved claims."""
        limit = max(1, min(int(limit), 200))
        prefix = str(source_prefix or "").strip().strip("/")
        claims = self.list_claims(project_id=project_id, limit=limit)
        if prefix:
            claims = [claim for claim in claims
                      if claim["source_id"] == prefix or claim["source_id"].startswith(prefix + "/")]
        with self.store._session() as db:
            if prefix:
                docs = db.execute(
                    "SELECT path,title FROM kb_docs WHERE path=? OR path LIKE ? ORDER BY path LIMIT ?",
                    (prefix, prefix + "/%", limit)
                ).fetchall()
            else:
                docs = db.execute("SELECT path,title FROM kb_docs ORDER BY path LIMIT ?", (limit,)).fetchall()
        sources = [{"id": "source:" + row["path"], "path": row["path"], "title": row["title"]}
                   for row in docs]
        source_paths = {item["path"] for item in sources}
        if project_id:
            # A project view must not reveal unrelated indexed document names.
            allowed_paths = {claim["source_id"] for claim in claims}
            sources = [item for item in sources if item["path"] in allowed_paths]
            source_paths = {item["path"] for item in sources}
        claim_nodes = []
        edges = []
        by_subject = {}
        for claim in claims:
            node_id = "claim:" + claim["claim_id"]
            claim_nodes.append({
                "id": node_id, "claim_id": claim["claim_id"], "subject_key": claim["subject_key"],
                "predicate": claim["predicate"], "value": claim["value"], "scope": claim["scope"],
                "source_id": claim["source_id"], "source_heading": claim["source_heading"],
                "authority": claim["authority"], "valid_from": claim["valid_from"],
                "valid_until": claim["valid_until"],
            })
            if claim["source_id"] in source_paths:
                edges.append({"from": node_id, "to": "source:" + claim["source_id"],
                              "relation": "SUPPORTED_BY", "evidence": claim["evidence"][:500]})
            key = (claim["subject_key"], json.dumps(claim["scope"], ensure_ascii=False, sort_keys=True))
            by_subject.setdefault(key, []).append(node_id)
        # Shared subject is a navigational grouping, not a claim that values agree.
        for (subject, _scope), node_ids in by_subject.items():
            for index, left in enumerate(node_ids):
                for right in node_ids[index + 1:]:
                    if len(edges) >= 500:
                        break
                    edges.append({"from": left, "to": right, "relation": "SAME_SUBJECT",
                                  "subject_key": subject})
        cases = self.list_conflict_cases(limit=200)
        if project_id:
            cases = [case for case in cases if case.get("scope", {}).get("project_id") == project_id]
        if prefix:
            cases = [case for case in cases if all(
                str(claim.get("source_id") or "").startswith(prefix + "/") or
                str(claim.get("source_id") or "") == prefix
                for claim in case.get("claims", [])
            )]
        known_claim_ids = {claim["claim_id"] for claim in claims}
        for case in cases:
            case_claims = case.get("claims", [])
            if len(case_claims) >= 2:
                left = str(case_claims[0].get("claim_id") or "")
                right = str(case_claims[1].get("claim_id") or "")
                if left in known_claim_ids and right in known_claim_ids:
                    edges.append({"from": "claim:" + left, "to": "claim:" + right,
                                  "relation": "CONFLICTS_WITH", "conflict_id": case["conflict_id"],
                                  "resolution": case["resolution"]})
        claimed_sources = {claim["source_id"] for claim in claims}
        unmapped_sources = [item for item in sources if item["path"] not in claimed_sources]
        orphan_claims = [claim["claim_id"] for claim in claims if claim["source_id"] not in source_paths]
        incomplete_claims = []
        for claim in claims:
            missing = []
            if not claim["conditions"]:
                missing.append("conditions")
            if not claim["valid_from"] and not claim["valid_until"]:
                missing.append("validity_period")
            if claim["authority"] in ("", "unknown"):
                missing.append("authority")
            if missing:
                incomplete_claims.append({"claim_id": claim["claim_id"], "missing": missing})
        return {
            "read_only": True,
            "scope": {"project_id": project_id, "source_prefix": prefix or None},
            "nodes": {"sources": sources, "claims": claim_nodes},
            "edges": edges,
            "gaps": {
                "unmapped_sources": unmapped_sources[:100],
                "orphan_claims": orphan_claims[:100],
                "incomplete_claims": incomplete_claims[:100],
                "unresolved_conflicts": [case["conflict_id"] for case in cases
                                         if case["resolution"] == "UNRESOLVED"][:100],
            },
            "summary": {
                "sources": len(sources), "claims": len(claim_nodes), "edges": len(edges),
                "unmapped_sources": len(unmapped_sources), "orphan_claims": len(orphan_claims),
                "incomplete_claims": len(incomplete_claims),
                "unresolved_conflicts": sum(case["resolution"] == "UNRESOLVED" for case in cases),
            },
            "note": "Связи SAME_SUBJECT означают только общий ключ объекта; они не подтверждают совпадение значений.",
        }

    def _save_conflict_case(self, case: dict, fingerprint: str) -> None:
        now = _now()
        scope_json = json.dumps(case["scope"], ensure_ascii=False, sort_keys=True)
        claims_json = json.dumps(case["claims"], ensure_ascii=False, sort_keys=True)
        reasons_json = json.dumps(case["reason_codes"], ensure_ascii=False)
        with self.store._session() as db:
            existing = db.execute("SELECT * FROM kb_conflicts WHERE fingerprint = ?", (fingerprint,)).fetchone()
            if existing:
                unchanged = (existing["claims_json"] == claims_json and existing["reason_codes_json"] == reasons_json
                             and existing["scope_json"] == scope_json)
                if unchanged:
                    return
                snapshot = {key: existing[key] for key in existing.keys()}
                db.execute("INSERT OR IGNORE INTO kb_conflict_history(conflict_id, revision, snapshot_json, created_at) VALUES (?,?,?,?)",
                           (existing["conflict_id"], existing["revision"], json.dumps(snapshot, ensure_ascii=False), now))
                db.execute("""UPDATE kb_conflicts SET claims_json=?, reason_codes_json=?, scope_json=?,
                              revision=revision+1, updated_at=? WHERE fingerprint=?""",
                           (claims_json, reasons_json, scope_json, now, fingerprint))
                return
            db.execute("""INSERT INTO kb_conflicts
                (conflict_id, fingerprint, subject_key, scope_json, claims_json, relation, resolution,
                 reason_codes_json, owner_decision_required, revision, created_at, updated_at)
                VALUES (?,?,?,?,?,'CONTRADICTS','UNRESOLVED',?,1,1,?,?)""",
                (case["conflict_id"], fingerprint, case["subject_key"], scope_json, claims_json, reasons_json, now, now))

    def list_conflict_cases(self, limit: int = 50) -> list[dict]:
        limit = max(1, min(int(limit), 200))
        with self.store._session() as db:
            rows = db.execute("SELECT * FROM kb_conflicts ORDER BY updated_at DESC LIMIT ?", (limit,)).fetchall()
        return [{
            "conflict_id": row["conflict_id"], "subject_key": row["subject_key"],
            "scope": json.loads(row["scope_json"]), "claims": json.loads(row["claims_json"]),
            "relation": row["relation"], "resolution": row["resolution"],
            "reason_codes": json.loads(row["reason_codes_json"]),
            "owner_decision_required": bool(row["owner_decision_required"]),
            "revision": row["revision"], "created_at": row["created_at"], "updated_at": row["updated_at"],
        } for row in rows]

    def decide_conflict_case(self, conflict_id: str, decision: str, note: str = "", actor: str = "owner") -> dict:
        """Record an explicit owner decision without rewriting source claims or choosing silently."""
        allowed = {"ACCEPT_LEFT", "ACCEPT_RIGHT", "KEEP_BOTH", "MARK_NOT_COMPARABLE", "DEFER"}
        conflict_id = str(conflict_id or "").strip()[:80]
        decision = str(decision or "").strip().upper()
        note = str(note or "").strip()[:1000]
        actor = str(actor or "owner").strip()[:80] or "owner"
        if not conflict_id or decision not in allowed:
            raise KnowledgeBaseError("Укажите конфликт и допустимое решение")
        now = _now()
        with self.store._session() as db:
            row = db.execute("SELECT * FROM kb_conflicts WHERE conflict_id = ?", (conflict_id,)).fetchone()
            if row is None:
                raise KnowledgeBaseError("Конфликт не найден")
            next_revision = int(row["revision"]) + 1
            snapshot = {key: row[key] for key in row.keys()}
            db.execute(
                "INSERT OR IGNORE INTO kb_conflict_history(conflict_id, revision, snapshot_json, created_at) VALUES (?,?,?,?)",
                (conflict_id, row["revision"], json.dumps(snapshot, ensure_ascii=False), now),
            )
            db.execute(
                """UPDATE kb_conflicts SET resolution=?, owner_decision_required=?, revision=?, updated_at=?
                   WHERE conflict_id=?""",
                (decision, 1 if decision == "DEFER" else 0, next_revision, now, conflict_id),
            )
            db.execute(
                """INSERT INTO kb_conflict_decisions(conflict_id, revision, decision, note, actor, created_at)
                   VALUES (?,?,?,?,?,?)""",
                (conflict_id, next_revision, decision, note, actor, now),
            )
            updated = db.execute("SELECT * FROM kb_conflicts WHERE conflict_id=?", (conflict_id,)).fetchone()
        return {
            "conflict_id": conflict_id, "resolution": updated["resolution"],
            "owner_decision_required": bool(updated["owner_decision_required"]),
            "revision": updated["revision"], "decision": decision, "note": note, "actor": actor,
        }

    def conflict_decision_history(self, conflict_id: str, limit: int = 50) -> list[dict]:
        limit = max(1, min(int(limit), 200))
        with self.store._session() as db:
            rows = db.execute(
                """SELECT revision, decision, note, actor, created_at FROM kb_conflict_decisions
                   WHERE conflict_id=? ORDER BY revision DESC LIMIT ?""",
                (str(conflict_id or "")[:80], limit),
            ).fetchall()
        return [dict(row) for row in rows]

    # ---- configuration --------------------------------------------------
    def config(self) -> dict:
        value = self.settings.get("kb.config", {})
        return value if isinstance(value, dict) else {}

    def configure(self, payload: dict) -> dict:
        config = self.config()
        if "folder" in payload:
            folder = (payload.get("folder") or "").strip()
            if folder and not Path(folder).expanduser().is_dir():
                raise KnowledgeBaseError("Папка не найдена")
            config["folder"] = str(Path(folder).expanduser()) if folder else ""
        if "repo" in payload:
            repo = (payload.get("repo") or "").strip()
            repo = re.sub(r"^https?://github\.com/", "", repo).strip("/").removesuffix(".git")
            if repo and not REPO.fullmatch(repo):
                raise KnowledgeBaseError("Укажите репозиторий в виде owner/name или ссылкой GitHub")
            config["repo"] = repo
        if "branch" in payload:
            branch = (payload.get("branch") or "").strip()
            if branch and not re.fullmatch(r"[\w./-]{1,100}", branch):
                raise KnowledgeBaseError("Некорректная ветка")
            config["branch"] = branch
        if "token" in payload and self.secrets is not None:
            token = (payload.get("token") or "").strip()
            if token:
                if not re.fullmatch(r"[A-Za-z0-9_]{20,255}", token):
                    raise KnowledgeBaseError("Некорректный токен GitHub")
                self.secrets.set("kb.github", token)
            else:
                try:
                    self.secrets.delete("kb.github")
                except Exception:
                    pass
        self.settings.set("kb.config", config)
        return self.describe()

    def enable_auto_sync(self) -> None:
        self.start_background_sync()

    def describe(self) -> dict:
        config = self.config()
        with self.store._session() as db:
            docs = db.execute("SELECT COUNT(*) FROM kb_docs").fetchone()[0]
            chunks = db.execute("SELECT COUNT(*) FROM kb_chunks").fetchone()[0]
            items = [dict(r) for r in db.execute(
                "SELECT path, title, type, status FROM kb_docs ORDER BY path LIMIT 300")]
        has_token = False
        if self.secrets is not None:
            try:
                has_token = bool(self.secrets.get("kb.github"))
            except Exception:
                has_token = False
        with self.store._session() as db:
            vectors = db.execute("SELECT COUNT(*) FROM kb_vectors").fetchone()[0]
        return {"semantic": bool(self.settings.get("kb.embed_model")) and vectors > 0,
                "embed_model": self.settings.get("kb.embed_model"), "folder": config.get("folder", ""), "repo": config.get("repo", ""), "branch": config.get("branch", ""),
                "has_token": has_token, "documents": docs, "sections": chunks, "items": items,
                "last_sync": self.settings.get("kb.last_sync"), "status": dict(self.status)}

    # ---- sync -----------------------------------------------------------
    def _collect_folder(self, folder: Path) -> dict[str, str]:
        files: dict[str, str] = {}
        root = folder.resolve()
        for path in sorted(root.rglob("*.md")):
            if any(part in SKIP_DIRS for part in path.relative_to(root).parts):
                continue
            if path.is_symlink() or path.stat().st_size > MAX_DOC:
                continue
            files[path.relative_to(root).as_posix()] = path.read_text("utf-8", errors="replace")
            if len(files) >= MAX_DOCS:
                break
        return files

    def _collect_github(self, repo: str, branch: str) -> dict[str, str]:
        url = f"https://api.github.com/repos/{repo}/zipball" + (f"/{branch}" if branch else "")
        headers = {"Accept": "application/vnd.github+json", "User-Agent": "Malenia-KB"}
        token = self.secrets.get("kb.github") if self.secrets is not None else None
        if token:
            headers["Authorization"] = f"Bearer {token}"
        try:
            with self.opener.open(Request(url, headers=headers), timeout=60) as response:
                raw = response.read(60 * 1024 * 1024 + 1)
        except HTTPError as error:
            if error.code in (401, 403, 404):
                raise KnowledgeBaseError("Нет доступа к репозиторию. Для приватного репозитория нужен токен GitHub с правом чтения (Contents: Read).") from None
            raise KnowledgeBaseError(f"GitHub ответил ошибкой {error.code}") from None
        except (URLError, OSError):
            raise KnowledgeBaseError("Нет связи с GitHub") from None
        if len(raw) > 60 * 1024 * 1024:
            raise KnowledgeBaseError("Репозиторий слишком большой")
        files: dict[str, str] = {}
        with zipfile.ZipFile(io.BytesIO(raw)) as archive:
            for info in archive.infolist():
                parts = info.filename.split("/", 1)
                if len(parts) < 2 or info.is_dir() or not parts[1].lower().endswith(".md"):
                    continue
                if any(part in SKIP_DIRS for part in parts[1].split("/")) or info.file_size > MAX_DOC:
                    continue
                files[parts[1]] = archive.read(info).decode("utf-8", errors="replace")
                if len(files) >= MAX_DOCS:
                    break
        return files

    def sync(self) -> dict:
        if not self._lock.acquire(blocking=False):
            raise KnowledgeBaseError("Синхронизация уже идёт")
        try:
            self.status = {"state": "syncing", "error": None}
            config = self.config()
            files: dict[str, str] = {}
            if config.get("folder"):
                folder = Path(config["folder"])
                if not folder.is_dir():
                    raise KnowledgeBaseError("Папка базы знаний не найдена")
                files.update(self._collect_folder(folder))
            if config.get("repo"):
                files.update({k: v for k, v in self._collect_github(config["repo"], config.get("branch", "")).items() if k not in files})
            if not config.get("folder") and not config.get("repo"):
                raise KnowledgeBaseError("Укажите папку или репозиторий базы знаний")
            self._index(files)
            self._embed_all()
            self.settings.set("kb.last_sync", _now())
            self.status = {"state": "done", "error": None}
            return self.describe()
        except KnowledgeBaseError as error:
            from . import diagnostics
            diagnostics.record("kb_sync_failed", str(error))
            self.status = {"state": "failed", "error": str(error)}
            raise
        except Exception as error:  # keep the agent running whatever the content is
            self.status = {"state": "failed", "error": "Не удалось прочитать базу знаний"}
            raise KnowledgeBaseError("Не удалось прочитать базу знаний") from error
        finally:
            self._lock.release()

    def _index(self, files: dict[str, str]) -> None:
        with self.store._session() as db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("DELETE FROM kb_docs")
            db.execute("DELETE FROM kb_chunks")
            db.execute("DELETE FROM kb_vectors")
            for path, text in files.items():
                meta, body = _frontmatter(text)
                first = re.search(r"^#\s+(.+)$", body, re.M)
                title = meta.get("title") or (first.group(1).strip() if first else Path(path).stem)
                db.execute("INSERT INTO kb_docs VALUES (?,?,?,?,?,?,?)",
                           (path, title[:200], meta.get("type"), meta.get("status"), meta.get("tags"), body, _now()))
                for heading, content in split_sections(body, title):
                    db.execute("INSERT INTO kb_chunks(path, heading, content) VALUES (?,?,?)", (path, heading, content))

    # ---- updating instructions ("Дополни инструкцию") -------------------
    def update_document(self, path: str, text: str, section: str | None = None, mode: str = "append") -> dict:
        """Add to (or replace) a section of a document and save it to the source (GitHub or folder)."""
        text = (text or "").strip()
        if not text or len(text) > 20000:
            raise KnowledgeBaseError("Пустой или слишком длинный текст")
        if mode not in ("append", "replace"):
            raise KnowledgeBaseError("Неизвестный режим изменения")
        if not re.fullmatch(r"[^\0]{1,300}\.md", path or "") or ".." in path or path.startswith("/"):
            raise KnowledgeBaseError("Некорректный путь документа")
        config = self.config()
        if config.get("repo"):
            original, sha = self._github_file(config["repo"], config.get("branch", ""), path)
        elif config.get("folder"):
            file = (Path(config["folder"]) / path).resolve()
            if not str(file).startswith(str(Path(config["folder"]).resolve())):
                raise KnowledgeBaseError("Некорректный путь документа")
            original, sha = (file.read_text("utf-8") if file.exists() else ""), None
        else:
            raise KnowledgeBaseError("База знаний не подключена")
        updated = _edit_markdown(original, text, section, mode)
        message = f"Маления: {'дополнение' if mode == 'append' else 'правка'} — {Path(path).stem}" + (f" › {section}" if section else "")
        if config.get("repo"):
            self._github_put(config["repo"], config.get("branch", ""), path, updated, sha, message)
        else:
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text(updated, "utf-8")
        try:
            self.sync()
        except KnowledgeBaseError:
            pass
        return {"path": path, "section": section, "saved": True}

    def _github_headers(self) -> dict:
        headers = {"Accept": "application/vnd.github+json", "User-Agent": "Malenia-KB",
                   "Content-Type": "application/json"}
        token = self.secrets.get("kb.github") if self.secrets is not None else None
        if not token:
            raise KnowledgeBaseError("Для записи в базу нужен токен GitHub с правом Contents: Read and write")
        headers["Authorization"] = f"Bearer {token}"
        return headers

    def _github_file(self, repo: str, branch: str, path: str) -> tuple[str, str | None]:
        import base64
        import json as _json
        from urllib.parse import quote
        url = f"https://api.github.com/repos/{repo}/contents/{quote(path)}" + (f"?ref={quote(branch)}" if branch else "")
        try:
            with self.opener.open(Request(url, headers=self._github_headers()), timeout=30) as response:
                data = _json.loads(response.read(5 * 1024 * 1024))
        except HTTPError as error:
            if error.code == 404:
                return "", None
            raise KnowledgeBaseError("GitHub не дал прочитать документ") from None
        except (URLError, OSError):
            raise KnowledgeBaseError("Нет связи с GitHub") from None
        return base64.b64decode(data.get("content") or "").decode("utf-8", "replace"), data.get("sha")

    def _github_put(self, repo: str, branch: str, path: str, content: str, sha: str | None, message: str) -> None:
        import base64
        import json as _json
        from urllib.parse import quote
        body = {"message": message, "content": base64.b64encode(content.encode("utf-8")).decode()}
        if sha:
            body["sha"] = sha
        if branch:
            body["branch"] = branch
        request = Request(f"https://api.github.com/repos/{repo}/contents/{quote(path)}",
                          data=_json.dumps(body).encode(), headers=self._github_headers(), method="PUT")
        try:
            with self.opener.open(request, timeout=30) as response:
                response.read(1024 * 1024)
        except HTTPError as error:
            if error.code in (401, 403, 404):
                raise KnowledgeBaseError("Токен GitHub не разрешает запись. Нужен fine-grained токен с правом "
                                         "Contents: Read and write для репозитория базы.") from None
            if error.code == 409:
                raise KnowledgeBaseError("Документ изменился одновременно — повторите") from None
            raise KnowledgeBaseError(f"GitHub ответил ошибкой {error.code}") from None
        except (URLError, OSError):
            raise KnowledgeBaseError("Нет связи с GitHub") from None

    # ---- meaning-based search (embeddings) ------------------------------
    def _embed_model(self) -> str | None:
        if self.embedder is None:
            return None
        try:
            return self.embedder.embedding_model()
        except Exception:
            return None

    def _embed_all(self) -> None:
        model = self._embed_model()
        self.settings.set("kb.embed_model", model)
        if not model:
            return
        with self.store._session() as db:
            rows = [(r[0], r[1], r[2]) for r in db.execute("SELECT rowid, heading, content FROM kb_chunks")]
        try:
            for start in range(0, len(rows), 32):
                batch = rows[start:start + 32]
                vectors = self.embedder.embed(model, [f"{h}\n{c}"[:2000] for _, h, c in batch])
                with self.store._session() as db:
                    db.executemany("INSERT OR REPLACE INTO kb_vectors VALUES (?, ?)",
                                   [(rowid, _pack(vector)) for (rowid, _, _), vector in zip(batch, vectors)])
                self.status = {"state": "syncing", "error": None, "embedded": start + len(batch), "total": len(rows)}
        except Exception:
            # Meaning search is a bonus: keyword search keeps working.
            self.settings.set("kb.embed_model", None)

    def _semantic(self, query: str, limit: int, scope: str | None) -> list[tuple[int, float]]:
        model = self.settings.get("kb.embed_model")
        if not model or self.embedder is None:
            return []
        try:
            target = _normalise(self.embedder.embed(model, [query[:2000]])[0])
        except Exception:
            return []
        with self.store._session() as db:
            rows = db.execute("""SELECT v.chunk, v.vector FROM kb_vectors v JOIN kb_chunks c ON c.rowid = v.chunk
                                 WHERE (? = '' OR c.path LIKE ?)""", (scope or "", (scope or "") + "%")).fetchall()
        scored = []
        for chunk, blob in rows:
            vector = array("f")
            vector.frombytes(blob)
            if len(vector) == len(target):
                scored.append((chunk, sum(a * b for a, b in zip(target, vector))))
        scored.sort(key=lambda item: -item[1])
        return scored[:limit]

    def start_background_sync(self, interval: int = 1800) -> None:
        """Keep a configured knowledge base fresh while the app runs."""
        config = self.config()
        if self._sync_thread is not None or not (config.get("repo") or config.get("folder")):
            return

        def loop():
            while True:
                config = self.config()
                if config.get("repo") or config.get("folder"):
                    try:
                        self.sync()
                    except KnowledgeBaseError:
                        pass
                time.sleep(interval)
        self._sync_thread = threading.Thread(target=loop, name="malenia-kb-sync", daemon=True)
        self._sync_thread.start()

    # ---- retrieval ------------------------------------------------------
    def search(self, query: str, limit: int = 5, scope: str | None = None) -> list[dict]:
        fts = _fts_query(query or "")
        if not fts:
            return []
        with self.store._session() as db:
            try:
                rows = db.execute(
                    """SELECT c.rowid AS chunk, c.path, c.heading, c.content, d.type, bm25(kb_chunks, 0, 2.0, 1.0) AS score
                       FROM kb_chunks c JOIN kb_docs d ON d.path = c.path
                       WHERE kb_chunks MATCH ? AND (? = '' OR c.path LIKE ?) ORDER BY score LIMIT ?""",
                    (fts, scope or "", (scope or "") + "%", limit * 3)).fetchall()
            except Exception:
                rows = []
        keyword = [dict(r) for r in rows]
        for item in keyword:
            item["score"] -= 1.5 if (item["type"] or "").startswith("operational") else 0
        keyword.sort(key=lambda item: item["score"])
        meaning = self._semantic(query, limit * 3, scope)
        if not meaning:
            return [{k: item[k] for k in ("path", "heading", "content", "score")} for item in keyword[:limit]]
        # Reciprocal rank fusion of keyword and meaning results.
        fused: dict[int, float] = {}
        for rank, item in enumerate(keyword):
            fused[item["chunk"]] = fused.get(item["chunk"], 0) + 1 / (60 + rank)
        for rank, (chunk, _) in enumerate(meaning):
            fused[chunk] = fused.get(chunk, 0) + 1 / (60 + rank)
        best = sorted(fused, key=lambda chunk: -fused[chunk])[:limit]
        known = {item["chunk"]: item for item in keyword}
        results = []
        with self.store._session() as db:
            for chunk in best:
                item = known.get(chunk)
                if item is None:
                    row = db.execute("SELECT path, heading, content FROM kb_chunks WHERE rowid = ?", (chunk,)).fetchone()
                    if row is None:
                        continue
                    item = dict(row)
                results.append({"path": item["path"], "heading": item["heading"], "content": item["content"],
                                "score": -fused[chunk]})
        return results

    def document(self, path: str, section: str | None = None) -> dict:
        with self.store._session() as db:
            row = db.execute("SELECT path, title, body FROM kb_docs WHERE path = ?", (path,)).fetchone()
            if row is None:
                row = db.execute("SELECT path, title, body FROM kb_docs WHERE title LIKE ? OR path LIKE ? LIMIT 1",
                                 (f"%{path}%", f"%{path}%")).fetchone()
        if row is None:
            raise KnowledgeBaseError("Документ не найден")
        body = row["body"]
        if section:
            parts = [content for heading, content in split_sections(body, row["title"]) if section.casefold() in heading.casefold()]
            body = "\n\n".join(parts) if parts else body
        return {"path": row["path"], "title": row["title"], "content": body[:30000], "truncated": len(body) > 30000}

    def context_for(self, query: str, budget: int = 5000, scope: str | None = None) -> list[dict]:
        """Build model context without crossing an explicitly selected project scope.

        A project scope is a hard boundary, not a ranking preference. Global
        fallback here can silently mix another project's instructions into the
        active conversation. Callers that intentionally need cross-project
        comparison must request it explicitly through a separate retrieval path.
        """
        chosen, used = [], 0
        found = self.search(query, 6, scope) if scope else self.search(query, 6)
        for item in found:
            if used + len(item["content"]) > budget:
                continue
            chosen.append(item)
            used += len(item["content"])
        return chosen


def _normalise(vector) -> list[float]:
    norm = math.sqrt(sum(v * v for v in vector)) or 1.0
    return [v / norm for v in vector]


def _pack(vector) -> bytes:
    return array("f", _normalise(vector)).tobytes()


def _edit_markdown(original: str, text: str, section: str | None, mode: str) -> str:
    """Append to / replace the body of the section whose heading contains `section`."""
    if not original.strip():
        return (f"## {section}\n\n" if section else "") + text + "\n"
    lines = original.splitlines()
    if section:
        start = None
        level = 0
        for index, line in enumerate(lines):
            match = re.match(r"^(#{1,6})\s+(.*)$", line)
            if match and section.casefold() in match.group(2).casefold():
                start, level = index, len(match.group(1))
                break
        if start is not None:
            end = len(lines)
            for index in range(start + 1, len(lines)):
                match = re.match(r"^(#{1,6})\s+", lines[index])
                if match and len(match.group(1)) <= level:
                    end = index
                    break
            body_end = end
            while body_end > start + 1 and not lines[body_end - 1].strip():
                body_end -= 1
            if mode == "replace":
                new = lines[:start + 1] + [""] + text.splitlines() + [""] + lines[end:]
            else:
                new = lines[:body_end] + [""] + text.splitlines() + [""] + lines[end:]
            return "\n".join(new).rstrip() + "\n"
        return original.rstrip() + f"\n\n## {section}\n\n{text}\n"
    return original.rstrip() + "\n\n" + text + "\n"
