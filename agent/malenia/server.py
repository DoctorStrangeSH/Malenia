"""Authenticated loopback HTTP API for the desktop shell."""

from __future__ import annotations

import hmac
import hashlib
import json
import re
import sqlite3
import socket
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Lock
from urllib.parse import parse_qs, urlsplit

from . import __version__
from .ai import OllamaClient, AIError
from .knowledge import KnowledgeBase, KnowledgeError
from .skills import SkillRegistry, SkillError
from .google_sheets import GoogleSheetsConnector, GoogleSheetsError
from .order_check import evaluate_order
from .order_batch import preview_batch, OrderBatchError
from .permission_inbox import PermissionInbox
from .permissions import PermissionGate
from .resources import ResourceManager
from .store import TaskStore, SubmissionConflict
from . import assistant_api, extension_bridge
from .assistant_api import AssistantServices


MAX_BODY_BYTES = 8 * 1024


class MaleniaHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    # Windows SO_REUSEADDR can allow two listeners to bind the same endpoint.
    allow_reuse_address = not hasattr(socket, "SO_EXCLUSIVEADDRUSE")

    def server_bind(self) -> None:
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


def make_handler(store: TaskStore, token: str, resources: ResourceManager,
                 permissions: PermissionInbox | None = None, ai: OllamaClient | None = None,
                 google_sheets: GoogleSheetsConnector | None = None,
                 services: AssistantServices | None = None):
    services = services if services is not None else AssistantServices(store)
    inbox = permissions if permissions is not None else PermissionInbox(PermissionGate(store))
    knowledge = KnowledgeBase(store)
    skills = SkillRegistry(store)
    ai_client = ai if ai is not None else OllamaClient()
    ai_client.knowledge = knowledge
    ai_client.skills = skills
    sheets = google_sheets if google_sheets is not None else GoogleSheetsConnector()
    services.toolbox.sheets = sheets
    services.toolbox.web = ai_client.web
    pending_sheet_edits: dict[str, dict] = {}
    inventory_lookup_lock = Lock()

    class Handler(BaseHTTPRequestHandler):
        server_version = "MaleniaAgent/0.2"
        sys_version = ""

        def log_message(self, format: str, *args: object) -> None:
            # Avoid logging URLs, request bodies, or authorization headers.
            return

        def _send(self, status: int, payload: dict) -> None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            self.wfile.write(body)

        def _valid_host(self) -> bool:
            host = self.headers.get("Host", "")
            hostname = host.rsplit(":", 1)[0].strip("[]").lower()
            return hostname in {"127.0.0.1", "localhost"}

        def _authorized(self) -> bool:
            supplied = self.headers.get("Authorization", "")
            prefix = "Bearer "
            if not supplied.startswith(prefix):
                return False
            return hmac.compare_digest(supplied[len(prefix):], token)

        def _reject_access(self, status: int, error: str) -> None:
            # Windows can reset a closing socket with unread request data,
            # hiding the denial response. Discard only a bounded body, never
            # parse it, and cap waiting for an incomplete/untrusted request.
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if 0 < length <= 32 * 1024:
                    self.connection.settimeout(0.25)
                    self.rfile.read(length)
            except (ValueError, OSError):
                pass
            self._send(status, {"error": error})

        def _require_access(self) -> bool:
            if not self._valid_host():
                self._reject_access(403, "invalid_host")
                return False
            if not self._authorized():
                self._reject_access(401, "unauthorized")
                return False
            return True

        def _read_json(self, max_bytes: int = MAX_BODY_BYTES) -> dict | None:
            try:
                length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                self._send(400, {"error": "invalid_content_length"})
                return None
            if length <= 0 or length > max_bytes:
                self._send(413, {"error": "body_size_not_allowed"})
                return None
            try:
                raw = self.rfile.read(length)
                value = json.loads(raw.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                self._send(400, {"error": "invalid_json"})
                return None
            if not isinstance(value, dict):
                self._send(400, {"error": "json_object_required"})
                return None
            return value

        def do_GET(self) -> None:
            parsed = urlsplit(self.path)
            if parsed.path == "/health":
                self._send(200, {"status": "ok", "service": "malenia-agent", "version": __version__})
                return
            if not self._require_access():
                return
            if assistant_api.handle(self, "GET", parsed, services):
                return

            if parsed.path == "/v1/runtime":
                self._send(200, {"release": __version__, "protocol": 1,
                    "capabilities": ["local_chat", "task_idempotency", "explicit_knowledge", "knowledge_only", "public_search", "google_sheets_editor_approval", "order_preview", "order_batch_preview", "reviewed_skills",
                    "assistant", "cloud_providers", "self_learning", "lan_server", "hardware_profile"]})
            elif parsed.path == "/v1/knowledge":
                self._send(200, {"records": knowledge.list()})
            elif parsed.path == "/v1/skills":
                self._send(200, {"skills": skills.list(), "executable": False,
                                 "automatic_weight_updates": False})
            elif parsed.path == "/v1/ai/status":
                self._send(200, ai_client.status())
            elif parsed.path == "/v1/permissions":
                self._send(200, {"permissions": inbox.list_requests(), "execution_enabled": False})
            elif parsed.path == "/v1/integrations/google-sheets/status":
                self._send(200, sheets.status())
            elif parsed.path == "/v1/resources":
                self._send(200, {"resources": resources.snapshot().to_dict()})
            elif parsed.path == "/v1/tasks":
                query = parse_qs(parsed.query)
                try:
                    limit = int(query.get("limit", ["50"])[0])
                except ValueError:
                    limit = 50
                self._send(200, {"tasks": store.list_tasks(limit)})
            elif parsed.path == "/v1/events":
                query = parse_qs(parsed.query)
                try:
                    limit = int(query.get("limit", ["50"])[0])
                except ValueError:
                    limit = 50
                self._send(200, {"events": store.list_events(limit)})
            elif parsed.path == "/v1/browser/audit-job":
                self._send(200, {"job": store.latest_browser_audit_job()})
            elif parsed.path == "/v1/browser/audit-summary":
                self._send(200, {"audit": store.latest_browser_audit_summary(),
                                 "source_records_persisted": False})
            elif parsed.path == "/v1/browser/tabs":
                query = parse_qs(parsed.query)
                try:
                    limit = int(query.get("limit", ["20"])[0])
                except ValueError:
                    limit = 20
                self._send(200, {"tabs": store.list_browser_tabs(limit)})
            else:
                self._send(404, {"error": "not_found"})

        def do_DELETE(self) -> None:
            if not self._require_access():
                return
            parsed = urlsplit(self.path)
            if assistant_api.handle(self, "DELETE", parsed, services):
                return
            match = re.fullmatch(r"/v1/browser/tabs/([0-9a-fA-F-]{36})", parsed.path)
            if not match:
                self._send(404, {"error": "not_found"})
                return
            removed = store.delete_browser_tab(match.group(1))
            if not removed:
                self._send(404, {"error": "browser_tab_not_found"})
                return
            # This removes only Malenia's shared-tab record; it never closes the browser tab.
            self._send(200, {"removed": True, "browser_tab_closed": False})

        def do_OPTIONS(self) -> None:
            if not extension_bridge.handle(self, "OPTIONS", urlsplit(self.path).path, store, sheets):
                self._send(404, {"error": "not_found"})

        def do_POST(self) -> None:
            # The browser extension authenticates by its Origin, not the desktop token.
            if extension_bridge.handle(self, "POST", urlsplit(self.path).path, store, sheets):
                return
            if not self._require_access():
                return
            parsed = urlsplit(self.path)
            if assistant_api.handle(self, "POST", parsed, services):
                return

            if parsed.path == "/v1/browser/audit-cancel":
                payload = self._read_json(1024)
                if payload is None:
                    return
                if (set(payload) - {"job_id"} or ("job_id" in payload and
                        (not isinstance(payload["job_id"], str) or len(payload["job_id"]) != 36))):
                    self._send(422, {"error": "invalid_audit_request"})
                    return
                self._send(200, {"cancelled": store.cancel_browser_audit(job_id=payload.get("job_id")), "source_records_modified": False})
                return

            if parsed.path == "/v1/browser/audit-request":
                payload = self._read_json(1024)
                if payload is None:
                    return
                if payload:
                    self._send(422, {"error": "invalid_audit_request"})
                    return
                try:
                    job = store.request_browser_audit()
                except SubmissionConflict:
                    self._send(409, {"error": "browser_audit_already_active"})
                    return
                except sqlite3.Error:
                    self._send(503, {"error": "audit_job_unavailable"})
                    return
                self._send(202, {"job": job, "read_only": True})
                return

            if parsed.path == "/v1/orders/batch-preview":
                payload = self._read_json(128 * 1024)
                if payload is None:
                    return
                if set(payload) != {"rows"}:
                    self._send(422, {"error": "invalid_batch_preview_payload"})
                    return
                try:
                    result = preview_batch(payload["rows"])
                except OrderBatchError as error:
                    self._send(422, {"error": str(error)})
                    return
                self._send(200, result)
                return

            if parsed.path == "/v1/orders/preview":
                payload = self._read_json(16 * 1024)
                if payload is None:
                    return
                if set(payload) - {"order", "datalens_scans", "asgard_record"}:
                    self._send(422, {"error": "invalid_order_preview_payload"})
                    return
                if not isinstance(payload.get("order"), dict):
                    self._send(422, {"error": "order_required"})
                    return
                scans = payload.get("datalens_scans", [])
                if not isinstance(scans, list) or len(scans) > 100:
                    self._send(422, {"error": "invalid_datalens_scans"})
                    return
                asgard = payload.get("asgard_record")
                if asgard is not None and not isinstance(asgard, dict):
                    self._send(422, {"error": "invalid_asgard_record"})
                    return
                try:
                    proposal = evaluate_order(payload["order"], scans, asgard)
                except ValueError:
                    self._send(422, {"error": "invalid_order_preview_data"})
                    return
                self._send(200, {"proposal": proposal, "read_only": True, "source": "manual_input"})
                return

            if parsed.path == "/v1/integrations/google-sheets/analyze-active":
                payload = self._read_json(4096)
                if payload is None:
                    return
                if set(payload) - {"spreadsheet_url", "gid", "inventory_year"} or not isinstance(payload.get("spreadsheet_url"), str):
                    self._send(422, {"error": "invalid_google_sheets_active_url"})
                    return
                year = payload.get("inventory_year")
                if "inventory_year" in payload and (type(year) is not int or not 1900 <= year <= 2199):
                    self._send(422, {"error": "invalid_inventory_year"})
                    return
                try:
                    source = sheets.read_active_sheet(payload["spreadsheet_url"], payload.get("gid"))
                    from .inventa import analyze_inventa
                    report = analyze_inventa(source["values"], source["sheet_title"])
                    from .inventa_identification import build_identification_queue
                    # The ordinary UI gets counts, not all order/cargo identifiers.
                    report["identification"] = build_identification_queue(
                        source["values"], source["sheet_title"],
                        explicit_tab=source.get("gid_selected") is True, confirmed_year=year)["summary"]
                    self._send(200, {"source": {key: source[key] for key in (
                        "spreadsheet_id", "spreadsheet_title", "sheet_title", "sheet_id",
                        "range", "gid_selected") } | {"available_sheets": source.get("available_sheets", [])}, "analysis": report,
                        "read_only": True})
                except (GoogleSheetsError, ValueError) as error:
                    code = error.code if isinstance(error, GoogleSheetsError) else str(error)
                    self._send(422, {"error": code})
                return

            if parsed.path == "/v1/integrations/google-sheets/preview-direct-order":
                payload = self._read_json(4096)
                if payload is None:
                    return
                if (set(payload) - {"spreadsheet_url", "gid", "source_row", "search_url", "inventory_year"}
                        or not isinstance(payload.get("spreadsheet_url"), str)):
                    self._send(422, {"error": "invalid_direct_order_preview"})
                    return
                try:
                    source = sheets.read_active_sheet(payload["spreadsheet_url"], payload.get("gid"))
                    from .direct_order_preview import direct_order_preview
                    preview = direct_order_preview(source, payload.get("source_row"),
                        payload.get("search_url"), services.browser,
                        confirmed_year=payload.get("inventory_year"))
                    self._send(200, {"preview": preview})
                except (GoogleSheetsError, ValueError) as error:
                    code = error.code if isinstance(error, GoogleSheetsError) else str(error)
                    self._send(422, {"error": code})
                return

            if parsed.path == "/v1/integrations/google-sheets/preview-inventory-lookup":
                payload = self._read_json(4096)
                if payload is None:
                    return
                if (set(payload) - {"spreadsheet_url", "search_url", "tracker_url", "after_row", "inventory_year", "write_product"}
                        or not isinstance(payload.get("spreadsheet_url"), str)
                        or type(payload.get("write_product", False)) is not bool):
                    self._send(422, {"error": "invalid_inventory_lookup"})
                    return
                tabs = {item["url"] for item in store.list_browser_tabs(20)}
                if any(not isinstance(payload.get(key), str) or payload[key] not in tabs
                       for key in ("search_url", "tracker_url")):
                    self._send(422, {"error": "share_search_tabs_first"})
                    return
                # The native request can survive a WebView reload. Do not start a
                # second browser/write operation until that request has returned.
                if not inventory_lookup_lock.acquire(blocking=False):
                    self._send(409, {"error": "inventory_lookup_busy"})
                    return
                try:
                    source = sheets.read_active_sheet(payload["spreadsheet_url"])
                    from .inventory_lookup import inventory_lookup
                    preview = inventory_lookup(source, payload["search_url"], payload["tracker_url"],
                        payload.get("after_row", 0), services.browser, confirmed_year=payload.get("inventory_year"))
                    if payload.get("write_product") is True:
                        from .inventory_name_writeback import save_inventory_product
                        outcome = save_inventory_product(sheets, source, preview, inventory_year=payload.get("inventory_year"))
                        preview["sheet_write"] = outcome
                        preview["read_only"] = outcome not in {"name_saved", "review_note_saved", "naming_write_unconfirmed"}
                    self._send(200, {"preview": preview})
                except (GoogleSheetsError, ValueError) as error:
                    code = error.code if isinstance(error, GoogleSheetsError) else str(error)
                    self._send(422, {"error": code})
                finally:
                    inventory_lookup_lock.release()
                return

            if parsed.path == "/v1/integrations/google-sheets/reset-order-batch":
                payload = self._read_json(4096)
                if payload is None:
                    return
                if (set(payload) != {"spreadsheet_url"} or
                        not isinstance(payload.get("spreadsheet_url"), str)):
                    self._send(422, {"error": "invalid_google_sheets_active_url"})
                    return
                try:
                    source = sheets.read_active_sheet(payload["spreadsheet_url"])
                    source_hash = hashlib.sha256(
                        (source["spreadsheet_id"] + "\n" + source["sheet_title"]).encode("utf-8")
                    ).hexdigest()
                    reset = store.reset_inventa_batch_cursor(source_hash)
                    self._send(200, {"reset": reset, "read_only": True,
                                     "source_records_modified": False})
                except SubmissionConflict:
                    self._send(409, {"error": "browser_audit_already_active"})
                except (GoogleSheetsError, ValueError) as error:
                    self._send(422, {"error": error.code if isinstance(error, GoogleSheetsError) else str(error)})
                except sqlite3.Error:
                    self._send(503, {"error": "audit_job_unavailable"})
                return

            if parsed.path in {"/v1/integrations/google-sheets/check-first-order",
                               "/v1/integrations/google-sheets/check-order-batch"}:
                payload = self._read_json(4096)
                if payload is None:
                    return
                if (set(payload) - {"spreadsheet_url", "inventory_date", "mark_found"} or
                        not isinstance(payload.get("spreadsheet_url"), str)
                        or ("mark_found" in payload and type(payload["mark_found"]) is not bool)):
                    self._send(422, {"error": "invalid_google_sheets_active_url"})
                    return
                try:
                    from .inventa import analyze_inventa, validate_sheet_inventory_date
                    source = sheets.read_active_sheet(payload["spreadsheet_url"])
                    inventory_date = payload.get("inventory_date")
                    if inventory_date is not None:
                        if source.get("gid_selected") is not True:
                            raise ValueError("inventory_year_conflict")
                        inventory_date = validate_sheet_inventory_date(source["values"], source["sheet_title"], inventory_date)
                    is_batch = parsed.path.endswith("check-order-batch")
                    marking = is_batch and payload.get("mark_found") is True
                    analysis = analyze_inventa(source["values"], source["sheet_title"],
                                              audit_batch_limit=20 if is_batch else 0, skip_found=marking,
                                              inventory_date=inventory_date)
                    if is_batch:
                        source_hash = hashlib.sha256(
                            (source["spreadsheet_id"] + "\n" + source["sheet_title"]).encode("utf-8")
                        ).hexdigest()
                        fingerprint = analysis["audit_fingerprint"]
                        if payload.get("mark_found") is True:
                            # Read-only cursors cannot skip rows never marked.
                            fingerprint = hashlib.sha256((fingerprint + "\nmark_found:v4-skip-found").encode()).hexdigest()
                        offset = store.inventa_batch_position(source_hash, fingerprint)
                        if not analysis["eligible_audit_candidates"]:
                            self._send(422, {"error": analysis["first_order_blocker"] or "no_safe_audit_candidates"})
                            return
                        if offset >= analysis["eligible_audit_candidates"]:
                            self._send(409, {"error": "inventa_batch_complete",
                                             "eligible_orders": analysis["eligible_audit_candidates"]})
                            return
                        if offset:
                            analysis = analyze_inventa(source["values"], source["sheet_title"],
                                                      audit_batch_limit=20,
                                                      audit_batch_offset=offset, skip_found=marking,
                                                      inventory_date=inventory_date)
                        selected = analysis["audit_candidates"]
                        if not selected:
                            self._send(409, {"error": "inventa_batch_complete",
                                             "eligible_orders": analysis["eligible_audit_candidates"]})
                            return
                        from .inventa_writeback import build_context
                        marking = payload.get("mark_found") is True
                        writeback = build_context(source, analysis) if marking else None
                        job = store.request_browser_audit(batch=[
                            {"cargo_place": item["cargo_place"],
                             "inventory_date": item["inventory_date"]} for item in selected],
                            batch_cursor={"source_hash": source_hash,
                                          "fingerprint": fingerprint,
                                          "start": offset, "end": analysis["audit_next_offset"],
                                          "total": analysis["eligible_audit_candidates"]},
                            writeback_context=writeback)
                        self._send(202, {"job": job, "queued_orders": len(selected),
                                         "eligible_orders": analysis["eligible_audit_candidates"],
                                         "batch_start": offset, "batch_end": analysis["audit_next_offset"],
                                         "remaining_orders": analysis["remaining_audit_candidates"],
                                         "read_only": not marking, "write_enabled": marking})
                    else:
                        order = analysis["first_order"]
                        if order is None:
                            self._send(422, {"error": analysis["first_order_blocker"]})
                            return
                        job = store.request_browser_audit({
                            "cargo_place": order["cargo_place"],
                            "inventory_date": order["inventory_date"],
                        })
                        self._send(202, {"job": job, "source_row": order["source_row"],
                                         "read_only": True, "write_enabled": False})
                except SubmissionConflict:
                    self._send(409, {"error": "browser_audit_already_active"})
                except (GoogleSheetsError, ValueError) as error:
                    code = error.code if isinstance(error, GoogleSheetsError) else str(error)
                    self._send(422, {"error": code})
                except sqlite3.Error:
                    self._send(503, {"error": "audit_job_unavailable"})
                return

            if parsed.path == "/v1/integrations/google-sheets/edit-preview":
                payload = self._read_json(32 * 1024)
                if payload is None:
                    return
                if set(payload) != {"spreadsheet_id", "range", "values"}:
                    self._send(422, {"error": "invalid_google_sheets_edit_preview"})
                    return
                try:
                    before = sheets.read_values(payload["spreadsheet_id"], payload["range"], value_render_option="FORMULA")
                    proposed = payload["values"]
                    current = before.get("values", [])
                    if any(isinstance(value, str) and value.startswith("=")
                           for row in current for value in row):
                        self._send(409, {"error": "formula_cells_are_protected"})
                        return
                    if (not isinstance(proposed, list) or len(proposed) != len(current)
                            or any(not isinstance(row, list) for row in proposed)
                            or any(len(new) != len(old) for new, old in zip(proposed, current))):
                        self._send(422, {"error": "edit_shape_must_match_current_range"})
                        return
                    approval_id = str(uuid.uuid4())
                    pending_sheet_edits[approval_id] = {"spreadsheet_id": payload["spreadsheet_id"],
                        "range": payload["range"], "before": current, "after": proposed}
                    self._send(200, {"approval_id": approval_id, "range": payload["range"],
                        "before": current, "after": proposed, "requires_user_approval": True,
                        "write_performed": False})
                except (GoogleSheetsError, TypeError, KeyError) as error:
                    code = error.code if isinstance(error, GoogleSheetsError) else "invalid_google_sheets_edit_preview"
                    self._send(422, {"error": code})
                return

            if parsed.path == "/v1/integrations/google-sheets/edit-approve":
                payload = self._read_json(4096)
                if payload is None:
                    return
                if set(payload) != {"approval_id"} or not isinstance(payload["approval_id"], str):
                    self._send(422, {"error": "invalid_google_sheets_approval"})
                    return
                proposal = pending_sheet_edits.pop(payload["approval_id"], None)
                if proposal is None:
                    self._send(409, {"error": "google_sheets_approval_expired_or_used"})
                    return
                try:
                    latest = sheets.read_values(proposal["spreadsheet_id"], proposal["range"], value_render_option="FORMULA")
                    if latest.get("values", []) != proposal["before"]:
                        self._send(409, {"error": "google_sheets_source_changed_since_preview"})
                        return
                    written = sheets.write_values(proposal["spreadsheet_id"], proposal["range"], proposal["after"])
                    verified = sheets.read_values(proposal["spreadsheet_id"], proposal["range"])
                    if verified.get("values", []) != proposal["after"]:
                        self._send(502, {"error": "google_sheets_write_verification_failed"})
                        return
                    self._send(200, {"updated": True, "range": proposal["range"],
                        "updated_cells": written.get("updatedCells", 0), "verified": True})
                except GoogleSheetsError as error:
                    self._send(502, {"error": error.code})
                return

            if parsed.path in {
                "/v1/integrations/google-sheets/connect",
                "/v1/integrations/google-sheets/disconnect",
                "/v1/integrations/google-sheets/read",
            }:
                payload = self._read_json(32 * 1024)
                if payload is None:
                    return
                try:
                    if parsed.path.endswith("/connect"):
                        if set(payload) not in ({"client_id"}, {"client_id", "client_secret"}):
                            self._send(422, {"error": "invalid_google_oauth_client_id"})
                            return
                        result = sheets.start_connect(payload.get("client_id"), payload.get("client_secret"))
                    elif parsed.path.endswith("/disconnect"):
                        if payload:
                            self._send(422, {"error": "invalid_disconnect_payload"})
                            return
                        result = sheets.disconnect()
                    else:
                        if set(payload) != {"spreadsheet_id", "range"}:
                            self._send(422, {"error": "invalid_google_sheets_read_payload"})
                            return
                        result = sheets.read_values(payload.get("spreadsheet_id"), payload.get("range"))
                    self._send(200, result)
                except GoogleSheetsError as error:
                    status = 503 if error.code == "windows_credential_store_unavailable" else (
                        422 if error.code.startswith("invalid_") else 502
                    )
                    self._send(status, {"error": error.code})
                return

            if parsed.path in {"/v1/knowledge", "/v1/knowledge/import", "/v1/knowledge/delete", "/v1/knowledge/search"}:
                payload = self._read_json(32 * 1024)
                if payload is None:
                    return
                try:
                    if parsed.path == "/v1/knowledge":
                        result = {"record": knowledge.save(payload.get("request_id"), payload.get("title"),
                            payload.get("content"), payload.get("kind", "memory"))}
                    elif parsed.path.endswith("/search"):
                        result = {"sources": knowledge.retrieve(payload.get("query"), matched_only=True)}
                    elif parsed.path.endswith("/import"):
                        result = knowledge.import_folder(payload.get("folder"))
                    else:
                        record_id = payload.get("id")
                        if not isinstance(record_id, str) or re.fullmatch(r"[0-9a-f-]{36}", record_id) is None:
                            raise KnowledgeError("Некорректный идентификатор записи")
                        result = {"deleted": knowledge.delete(record_id)}
                    self._send(200, result)
                except KnowledgeError as error:
                    self._send(422, {"error": str(error)})
                return

            if parsed.path == "/v1/skills/suggest":
                payload = self._read_json(4096)
                if payload is None:
                    return
                try:
                    self._send(200, ai_client.suggest_skill(payload))
                except AIError as error:
                    self._send(error.status, {"error": error.code})
                return

            if parsed.path in ("/v1/skills/draft", "/v1/skills/approve",
                               "/v1/skills/delete", "/v1/skills/feedback"):
                payload = self._read_json(4096)
                if payload is None:
                    return
                try:
                    if parsed.path.endswith("/draft"):
                        if set(payload) != {"request_id", "title", "description",
                                           "instructions", "terms"}:
                            raise SkillError("invalid_skill_payload")
                        result = {"skill": skills.draft(
                            payload["request_id"], payload["title"],
                            payload["description"], payload["instructions"],
                            payload["terms"])}
                    elif parsed.path.endswith("/feedback"):
                        if set(payload) != {"request_id", "skill_id", "helpful"}:
                            raise SkillError("invalid_skill_payload")
                        result = skills.record_feedback(
                            payload["request_id"], payload["skill_id"],
                            payload["helpful"])
                    elif set(payload) != {"id"}:
                        raise SkillError("invalid_skill_payload")
                    elif parsed.path.endswith("/approve"):
                        result = {"skill": skills.approve(payload["id"])}
                    else:
                        result = {"deleted": skills.delete(payload["id"])}
                except (SkillError, TypeError, KeyError):
                    self._send(422, {"error": "invalid_skill_request"})
                    return
                self._send(200, result)
                return

            if parsed.path == "/v1/ai/chat":
                payload = self._read_json(32 * 1024)
                if payload is None:
                    return
                try:
                    self._send(200, ai_client.chat(payload))
                except AIError as error:
                    self._send(error.status, {"error": error.code})
                return

            match = re.fullmatch(r"/v1/permissions/([0-9a-fA-F-]{36})/decision", parsed.path)
            if match:
                payload = self._read_json()
                if payload is None:
                    return
                binding = payload.get("binding")
                decision = payload.get("decision")
                if (set(payload) != {"binding", "decision"}
                        or not isinstance(binding, str)
                        or re.fullmatch(r"[0-9a-f]{64}", binding) is None
                        or not isinstance(decision, str)
                        or decision not in {"allow", "deny", "revoke"}):
                    self._send(422, {"error": "invalid_permission_decision"})
                    return
                if not inbox.decide(match.group(1), binding, decision):
                    self._send(409, {"error": "permission_unavailable_or_changed"})
                    return
                self._send(200, {"updated": True, "execution_enabled": False})
                return

            if parsed.path == "/v1/tasks":
                payload = self._read_json()
                if payload is None:
                    return
                title = payload.get("title")
                description = payload.get("description", "")
                if not isinstance(title, str) or not title.strip() or len(title) > 200:
                    self._send(422, {"error": "title_required", "max_length": 200})
                    return
                if not isinstance(description, str) or len(description) > 2000:
                    self._send(422, {"error": "invalid_description", "max_length": 2000})
                    return
                request_id = payload.get("request_id")
                if request_id is not None and (not isinstance(request_id, str) or
                        re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", request_id) is None):
                    self._send(422, {"error": "invalid_request_id"})
                    return
                try:
                    task = store.create_task(title.strip(), description, request_id)
                except SubmissionConflict:
                    self._send(409, {"error": "request_content_changed"})
                    return
                self._send(201, {"task": task, "note": "Queued only; task execution is not implemented yet."})
                return

            match = re.fullmatch(r"/v1/tasks/([0-9a-fA-F-]{36})/cancel", parsed.path)
            if match:
                task = store.cancel_task(match.group(1))
                if task is None:
                    self._send(404, {"error": "task_not_found"})
                else:
                    self._send(200, {"task": task})
                return

            self._send(404, {"error": "not_found"})

    return Handler


def create_server(host: str, port: int, store: TaskStore, token: str) -> MaleniaHTTPServer:
    if host not in {"127.0.0.1", "localhost"}:
        raise ValueError("Malenia API may only bind to loopback")
    gate = PermissionGate(store)
    inbox = PermissionInbox(gate)
    services = AssistantServices(store)
    server = MaleniaHTTPServer((host, port), make_handler(store, token, ResourceManager(), inbox, services=services))
    server.services = services
    try:
        # Only the runtime that successfully owns the socket can invalidate grants.
        gate.invalidate_open()
        store.cancel_browser_audit("agent_restarted")
    except Exception:
        server.server_close()
        raise
    # Share the local model with other computers only if the user enabled it.
    services.lan.start_if_enabled()
    services.vault.start_background_sync()
    return server


def run_server(server: MaleniaHTTPServer) -> None:
    try:
        server.serve_forever(poll_interval=0.25)
    except KeyboardInterrupt:
        pass
    finally:
        services = getattr(server, "services", None)
        if services is not None:
            services.lan.stop()
        server.server_close()


def serve(host: str, port: int, store: TaskStore, token: str) -> None:
    run_server(create_server(host, port, store, token))
