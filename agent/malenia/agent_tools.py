"""Tools that let Malenia act, not only talk.

Risk levels:
  * safe    — read-only or local, reversible: executed immediately;
  * confirm — changes files or work systems: stored as a pending action and
              executed only after the user presses "Выполнить" in the chat;
  * ui      — performed by the desktop app (open a tool, start a check).
"""
from __future__ import annotations

import ast
import json
import math
import operator
import os
import re
import sqlite3
import uuid
from pathlib import Path
from typing import Any, Callable
from urllib.parse import quote

from .store import TaskStore, _now

MAX_READ = 60_000


class ToolError(Exception):
    pass


def _schema(properties: dict, required: list[str]) -> dict:
    return {"type": "object", "properties": properties, "required": required}


# ---- safe arithmetic --------------------------------------------------------
_OPS = {ast.Add: operator.add, ast.Sub: operator.sub, ast.Mult: operator.mul, ast.Div: operator.truediv,
        ast.FloorDiv: operator.floordiv, ast.Mod: operator.mod, ast.Pow: operator.pow,
        ast.USub: operator.neg, ast.UAdd: operator.pos}
_FUNCS = {"sqrt": math.sqrt, "round": round, "abs": abs, "min": min, "max": max, "log": math.log,
          "sin": math.sin, "cos": math.cos, "tan": math.tan, "pi": math.pi, "e": math.e, "ceil": math.ceil,
          "floor": math.floor, "sum": sum}


def calculate(expression: str) -> float:
    if not isinstance(expression, str) or len(expression) > 300:
        raise ToolError("Слишком длинное выражение")
    expression = expression.replace(",", ".").replace("^", "**").replace("×", "*").replace("÷", "/")

    def walk(node):
        if isinstance(node, ast.Expression):
            return walk(node.body)
        if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)):
            return node.value
        if isinstance(node, ast.BinOp) and type(node.op) in _OPS:
            left, right = walk(node.left), walk(node.right)
            if isinstance(node.op, ast.Pow) and abs(right) > 100:
                raise ToolError("Слишком большая степень")
            return _OPS[type(node.op)](left, right)
        if isinstance(node, ast.UnaryOp) and type(node.op) in _OPS:
            return _OPS[type(node.op)](walk(node.operand))
        if isinstance(node, ast.Name) and node.id in ("pi", "e"):
            return _FUNCS[node.id]
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in _FUNCS:
            return _FUNCS[node.func.id](*[walk(a) for a in node.args])
        if isinstance(node, (ast.List, ast.Tuple)):
            return [walk(item) for item in node.elts]
        raise ToolError("Разрешены только числа, + - * / ** % и функции sqrt, round, abs, min, max, log")

    try:
        return walk(ast.parse(expression, mode="eval"))
    except (SyntaxError, ZeroDivisionError, ValueError, TypeError, OverflowError) as error:
        raise ToolError(f"Не удалось вычислить: {error}") from None


# ---- workspace files --------------------------------------------------------
class Workspace:
    """A single folder the user allowed Malenia to read and (with approval) write."""

    TEXT = {".txt", ".md", ".csv", ".json", ".tsv", ".log", ".xml", ".html", ".py", ".js", ".ts", ".ini", ".yaml", ".yml"}

    def __init__(self, settings):
        self.settings = settings

    def root(self) -> Path:
        configured = self.settings.get("agent.workspace")
        root = Path(configured) if isinstance(configured, str) and configured else Path.home() / "Documents" / "Маления"
        root.mkdir(parents=True, exist_ok=True)
        return root.resolve()

    def set_root(self, path: str) -> str:
        candidate = Path(path).expanduser()
        if not candidate.is_absolute():
            raise ToolError("Нужен полный путь к папке")
        resolved = candidate.resolve()
        if resolved == Path(resolved.anchor) or resolved == Path.home().resolve():
            raise ToolError("Выберите отдельную папку, а не весь диск или домашнюю папку")
        resolved.mkdir(parents=True, exist_ok=True)
        self.settings.set("agent.workspace", str(resolved))
        return str(resolved)

    def resolve(self, relative: str) -> Path:
        if not isinstance(relative, str) or len(relative) > 300 or "\x00" in relative:
            raise ToolError("Некорректный путь")
        root = self.root()
        target = (root / relative.strip().lstrip("/\\")).resolve()
        if target != root and root not in target.parents:
            raise ToolError("Можно работать только внутри рабочей папки Малении")
        return target

    def list(self, relative: str = "") -> list[dict]:
        folder = self.resolve(relative or ".")
        if not folder.is_dir():
            raise ToolError("Папка не найдена")
        items = []
        for path in sorted(folder.iterdir())[:200]:
            if path.name.startswith("."):
                continue
            items.append({"name": path.name, "type": "folder" if path.is_dir() else "file",
                          "size": path.stat().st_size if path.is_file() else None})
        return items

    def read(self, relative: str) -> str:
        from .attachments import extract_text
        path = self.resolve(relative)
        if not path.is_file():
            raise ToolError("Файл не найден")
        if path.stat().st_size > 20 * 1024 * 1024:
            raise ToolError("Файл больше 20 МБ")
        return extract_text(path.name, path.read_bytes())[:MAX_READ]

    def write(self, relative: str, content: str) -> str:
        path = self.resolve(relative)
        if path.suffix.lower() not in self.TEXT:
            raise ToolError("Записывать можно только текстовые файлы (.txt, .md, .csv, .json …)")
        if not isinstance(content, str) or len(content) > 2_000_000:
            raise ToolError("Слишком большой файл")
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = path.with_name(path.name + ".malenia-tmp")
        temporary.write_text(content, encoding="utf-8-sig" if path.suffix.lower() == ".csv" else "utf-8")
        os.replace(temporary, path)
        return str(path.relative_to(self.root()))


SHOPS = {
    "market": {"domain": "market.yandex.ru", "search": "https://market.yandex.ru/search?text="},
    "lamoda": {"domain": "lamoda.ru", "search": "https://www.lamoda.ru/catalogsearch/result/?q="},
    "ozon": {"domain": "ozon.ru", "search": "https://www.ozon.ru/search/?text="},
    "wildberries": {"domain": "wildberries.ru", "search": "https://www.wildberries.ru/catalog/0/search.aspx?search="},
    "avito": {"domain": "avito.ru", "search": "https://www.avito.ru/rossiya?q="},
}

SPREADSHEET = re.compile(r"/spreadsheets/d/([A-Za-z0-9_-]{20,})")


def spreadsheet_id(value: str) -> str:
    if not isinstance(value, str):
        raise ToolError("Нужна ссылка на таблицу")
    match = SPREADSHEET.search(value)
    candidate = match.group(1) if match else value.strip()
    if not re.fullmatch(r"[A-Za-z0-9_-]{20,}", candidate):
        raise ToolError("Не похоже на ссылку Google Sheets")
    return candidate


class ToolBox:
    """Registry of tools offered to the model."""

    def __init__(self, store: TaskStore, settings, skills=None, sheets=None, web=None, knowledge=None, vault=None,
                 browser=None):
        self.vault = vault
        self.browser = browser
        self.store = store
        self.settings = settings
        self.skills = skills
        self.sheets = sheets
        self.web = web
        self.knowledge = knowledge
        self.workspace = Workspace(settings)
        with store._session() as db:
            db.execute("""CREATE TABLE IF NOT EXISTS pending_actions (
                id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, message_id TEXT,
                tool TEXT NOT NULL, arguments TEXT NOT NULL, summary TEXT NOT NULL,
                status TEXT NOT NULL, result TEXT, created_at TEXT NOT NULL)""")
        self.tools: dict[str, dict[str, Any]] = {}
        self._register()

    # ---- registration ---------------------------------------------------
    def add(self, name: str, description: str, parameters: dict, risk: str, handler: Callable[[dict], Any],
            summary: Callable[[dict], str] | None = None):
        self.tools[name] = {"name": name, "description": description, "parameters": parameters,
                            "risk": risk, "handler": handler, "summary": summary or (lambda a: name)}

    def specs(self, allow_web: bool = True) -> list[dict]:
        return [{"type": "function", "function": {"name": t["name"], "description": t["description"],
                                                   "parameters": t["parameters"]}}
                for t in self.tools.values() if allow_web or t["name"] != "web_search"]

    def _register(self):
        text = {"type": "string"}
        self.add("calculate", "Точно вычислить арифметическое выражение. Используй для любых расчётов вместо счёта в уме.",
                 _schema({"expression": {**text, "description": "Например (1250*3+400)/7"}}, ["expression"]), "safe",
                 lambda a: {"result": calculate(a.get("expression", ""))})
        self.add("prepare_task_plan",
                 "Подготовить read-only контекст для решения сложной многошаговой задачи: цель, ограничения, подходящие утверждённые навыки и релевантные знания текущего проекта. Используй перед выполнением нетривиальной задачи. Это не готовый план и не выполнение действий: самостоятельно синтезируй последовательность, критерии успеха, риски и недостающие данные. Не выдумывай контекст.",
                 _schema({"query": {**text, "description": "Цель пользователя или суть задачи"},
                          "constraints": {"type": "array", "items": text, "maxItems": 12,
                                          "description": "Явно заданные ограничения пользователя"},
                          "context": {"type": "object", "description": "Только явно известные условия: версия, система, среда, дата и т.п.",
                                      "additionalProperties": {"type": ["string", "number", "boolean"]}}},
                         ["query"]), "safe", self._prepare_task_plan)
        self.add("create_plan", "Сохранить задачу или план в список планов пользователя.",
                 _schema({"title": text, "details": text}, ["title"]), "safe", self._create_plan)
        self.add("list_plans", "Показать сохранённые планы и задачи пользователя.", _schema({}, []), "safe",
                 lambda a: {"plans": [{"title": t["title"], "details": t["description"][:300], "status": t["status"]}
                                      for t in self.store.list_tasks(30)]})
        self.add("learn_skill",
                 "Выучить навык: сохранить порядок действий, которому пользователь тебя учит "
                 "(«делай так», «запомни, как…», «в следующий раз…»). Навык будет применяться в похожих задачах.",
                 _schema({"title": {**text, "description": "Короткое название навыка"},
                          "when": {**text, "description": "Когда применять: ключевые слова и ситуации"},
                          "steps": {**text, "description": "Пошаговая инструкция"}}, ["title", "when", "steps"]),
                 "safe", self._learn_skill)
        self.add("list_files", "Список файлов в рабочей папке Малении (или её подпапке).",
                 _schema({"folder": {**text, "description": "Подпапка, пусто — корень"}}, []), "safe",
                 lambda a: {"root": str(self.workspace.root()), "items": self.workspace.list(a.get("folder") or "")})
        self.add("read_file", "Прочитать файл из рабочей папки (txt, csv, xlsx, docx, pdf и др.).",
                 _schema({"path": text}, ["path"]), "safe", lambda a: {"content": self.workspace.read(a.get("path", ""))})
        self.add("write_file", "Создать или перезаписать текстовый файл (txt, md, csv, json) в рабочей папке. Требует подтверждения.",
                 _schema({"path": text, "content": text}, ["path", "content"]), "confirm",
                 lambda a: {"saved": self.workspace.write(a.get("path", ""), a.get("content", ""))},
                 lambda a: f"Сохранить файл «{a.get('path', '')}» ({len(a.get('content') or '')} символов) в рабочей папке")
        self.add("read_google_sheet", "Прочитать лист Google-таблицы. Название листа можно писать как удобно — найдётся похожий.",
                 _schema({"spreadsheet": {**text, "description": "Ссылка или ID таблицы"},
                          "sheet": {**text, "description": "Название листа, например 03.10 (Тестик). Можно не указывать, если в ссылке есть gid"},
                          "range": {**text, "description": "Ячейки, например A1:H200 (по умолчанию A1:Z400)"}}, ["spreadsheet"]),
                 "safe", self._read_sheet)
        self.add("update_google_sheet",
                 "Записать значения в диапазон Google-таблицы. Формулы не перезаписываются. Требует подтверждения пользователя.",
                 _schema({"spreadsheet": text, "sheet": {**text, "description": "Название листа"},
                          "range": {**text, "description": "Ячейки, например C5:C9 (столбец «Наименование», нужные строки)"},
                          "values": {"type": "array", "items": {"type": "array", "items": {"type": "string"}}}},
                         ["spreadsheet", "range", "values"]), "confirm", self._write_sheet,
                 lambda a: f"Записать {sum(len(r) for r in a.get('values') or [])} ячеек в {a.get('range', '')}")
        self.add("browser_tabs", "Список рабочих вкладок, которые пользователь передал Малении из браузера.",
                 _schema({}, []), "safe",
                 lambda a: {"tabs": [{"title": t["title"], "url": t["url"]} for t in self.store.list_browser_tabs(20)]})
        self.add("shop_search",
                 "Найти товар в интернет-магазине (Яндекс Маркет, Lamoda, Ozon, Wildberries, Avito) по описанию. "
                 "Возвращает найденные карточки товаров и ссылку на поиск в самом магазине.",
                 _schema({"query": {**text, "description": "Описание товара: бренд, модель, тип, цвет, надписи"},
                          "shop": {"type": "string", "enum": list(SHOPS) + ["any"]}}, ["query"]),
                 "safe", self._shop_search)
        self.add("search_knowledge_base",
                 "Поиск по базе знаний пользователя (рабочие инструкции, процедуры, архитектура, решения). "
                 "Используй перед работой с рабочими процессами (инвентаризация, Asgard, статусы) и когда нужен опыт пользователя.",
                 _schema({"query": text}, ["query"]), "safe", self._kb_search)
        self.add("read_knowledge_document",
                 "Открыть документ базы знаний целиком или его раздел, чтобы понять процедуру полностью, а не по фрагменту.",
                 _schema({"path": {**text, "description": "Путь документа из результатов поиска или часть названия"},
                          "section": {**text, "description": "Необязательно: часть заголовка раздела"}}, ["path"]),
                 "safe", self._kb_document)
        claim_item = {"type": "object", "properties": {
            "source_heading": text, "evidence": text, "subject_key": text, "predicate": text,
            "value": {}, "conditions": {"type": ["object", "string", "null"]},
            "scope": {"type": "object"}, "valid_from": text, "valid_until": text, "authority": text
        }, "required": ["source_heading", "evidence", "subject_key", "predicate", "value"]}
        self.add("save_knowledge_claims",
                 "Сохранить извлечённые из документа структурированные утверждения. Каждое утверждение обязано содержать точную цитату evidence из указанного документа и заголовок раздела. Используй после чтения документа; не додумывай отсутствующие факты. Изменение требует подтверждения пользователя.",
                 _schema({"source_path": text, "claims": {"type": "array", "items": claim_item,
                          "minItems": 1, "maxItems": 100}}, ["source_path", "claims"]), "confirm",
                 self._kb_save_claims,
                 lambda a: f"Сохранить {len(a.get('claims') or [])} утверждений из {a.get('source_path', '')}")
        self.add("list_knowledge_claims",
                 "Показать структурированные утверждения, ранее извлечённые из базы знаний. Используй для анализа знаний и проверки связей.",
                 _schema({"limit": {"type": "integer", "minimum": 1, "maximum": 100}}, []), "safe",
                 self._kb_list_claims)
        self.add("prepare_knowledge_synthesis",
                 "Подготовить read-only пакет для ответа на сложный вопрос по нескольким источникам. Передавай context только с условиями, явно указанными пользователем в текущем запросе/разговоре или закреплёнными в настройках текущего проекта; не угадывай отсутствующие значения. Поле project_id определяется приложением и не принимается из context. Инструмент проверяет применимость утверждений, не генерирует окончательный вывод и ничего не сохраняет.",
                 _schema({"query": text,
                          "context": {"type": "object", "description": "Явно известный контекст запроса: system, version, environment, process, region, channel, as_of и другие ключи условий из источников. Не заполняй предположениями.",
                                      "additionalProperties": {"type": ["string", "number", "boolean"]}},
                          "limit": {"type": "integer", "minimum": 1, "maximum": 12}}, ["query"]), "safe",
                 self._kb_prepare_synthesis)
        self.add("get_knowledge_map",
                 "Построить read-only карту базы знаний: документы, сохранённые утверждения, подтверждённые источниками связи, общие темы, противоречия и пробелы. SAME_SUBJECT означает только общий ключ, не согласие значений. Учитывай область текущего проекта.",
                 _schema({"limit": {"type": "integer", "minimum": 1, "maximum": 200}}, []), "safe",
                 self._kb_knowledge_map)
        self.add("list_knowledge_conflicts",
                 "Показать сохранённые противоречия между утверждениями базы знаний. Используй, когда источники расходятся; не выбирай победителя автоматически.",
                 _schema({"limit": {"type": "integer", "minimum": 1, "maximum": 50}}, []), "safe",
                 self._kb_conflicts)
        self.add("decide_knowledge_conflict",
                 "Зафиксировать явное решение владельца по конфликту знаний. Никогда не решай самостоятельно: сначала покажи источники и попроси пользователя выбрать. Решение требует подтверждения.",
                 _schema({"conflict_id": text,
                          "decision": {"type": "string", "enum": ["ACCEPT_LEFT", "ACCEPT_RIGHT", "KEEP_BOTH", "MARK_NOT_COMPARABLE", "DEFER"]},
                          "note": {**text, "description": "Обоснование решения (необязательно)"}}, ["conflict_id", "decision"]), "confirm",
                 self._kb_decide_conflict,
                 lambda a: f"Зафиксировать решение {a.get('decision')} для конфликта {a.get('conflict_id')}")
        self.add("update_knowledge_base",
                 "Дополнить или исправить инструкцию в базе знаний пользователя (сохраняется в его репозиторий/папку). "
                 "Используй, когда пользователь поправил тебя или научил новому правилу и согласен закрепить это в инструкции. "
                 "Пиши в стиле документа, коротко и с «почему». Требует подтверждения пользователя.",
                 _schema({"path": {**text, "description": "Путь документа, например 05-Операционные-инструкции/INVENTORY_STATUSES.md"},
                          "section": {**text, "description": "Часть заголовка раздела, куда добавить (необязательно)"},
                          "text": {**text, "description": "Markdown, который добавить или которым заменить раздел"},
                          "mode": {"type": "string", "enum": ["append", "replace"], "description": "append — дописать (по умолчанию), replace — заменить раздел"}},
                         ["path", "text"]), "confirm", self._kb_update,
                 lambda a: f"Изменить базу знаний: {a.get('path', '')}" + (f" › {a.get('section')}" if a.get("section") else "") +
                           f"\n{'Заменить раздел' if a.get('mode') == 'replace' else 'Дописать'}:\n{str(a.get('text') or '')[:600]}")
        if self.browser is not None:
            ref = {"type": "integer", "description": "Номер элемента [N] из последнего снимка страницы"}
            self.add("browser_open",
                     "Открыть страницу в своей рабочей вкладке браузера (Asgard, DataLens, трекер и другие сайты, разрешённые "
                     "пользователем в расширении) и получить её текст и список элементов [N]. Используй, когда нужно самой "
                     "посмотреть данные в рабочей системе.",
                     _schema({"url": {**text, "description": "Полный адрес https://…"}}, ["url"]), "safe",
                     lambda a: self._browser("open", {"url": str(a.get("url") or "")[:2000]}))
            self.add("browser_read",
                     "Прочитать текущую страницу рабочей вкладки ещё раз (после загрузки или чтобы найти нужное). "
                     "focus — слова, вокруг которых показать текст (например номер заказа или «Наименование»).",
                     _schema({"focus": {**text, "description": "Необязательно: что искать на странице"}}, []), "safe",
                     lambda a: self._browser("read", {"focus": str(a.get("focus") or "")[:200]}))
            self.add("browser_type",
                     "Ввести текст в поле [N] на странице (например номер в поле поиска) и при submit=true нажать Enter.",
                     _schema({"ref": ref, "text": {**text, "description": "Что ввести"},
                              "submit": {"type": "boolean", "description": "Нажать Enter после ввода"}}, ["ref", "text"]), "safe",
                     lambda a: self._browser("type", {"ref": int(a.get("ref") or 0), "text": str(a.get("text") or "")[:500],
                                                      "submit": bool(a.get("submit", True))}))
            self.add("browser_click",
                     "Нажать на ссылку, вкладку или кнопку [N] на странице. Кнопки, которые меняют данные (сохранить, удалить, "
                     "изменить статус), расширение не нажимает — для них попроси пользователя.",
                     _schema({"ref": ref}, ["ref"]), "safe",
                     lambda a: self._browser("click", {"ref": int(a.get("ref") or 0)}))
            self.add("browser_back", "Вернуться на предыдущую страницу в рабочей вкладке.", _schema({}, []), "safe",
                     lambda a: self._browser("back", {}))
        self.add("open_inventory",
                 "Открыть инструмент инвентаризации (сверка листа ИНВенты с DataLens и Asgard) и при start=true запустить проверку выбранного листа.",
                 _schema({"start": {"type": "boolean"}}, []), "ui", lambda a: {"ui": "open_inventory", "start": bool(a.get("start"))},
                 lambda a: "Запустить проверку инвентаризации" if a.get("start") else "Открыть инвентаризацию")

    # ---- handlers -------------------------------------------------------
    BROWSER_ERRORS = {
        "extension_not_connected": "Расширение Маления не отвечает. Попроси пользователя открыть Яндекс Браузер с расширением.",
        "site_not_allowed": "Этот сайт не разрешён в расширении. Попроси пользователя разрешить сайт (кнопка «Поделиться вкладкой» или настройка источников).",
        "browser_timeout": "Браузер не ответил вовремя. Попробуй ещё раз или browser_read.",
        "risky_button": "Эта кнопка меняет данные — нажимать её можно только пользователю. Объясни ему, что нажать.",
        "element_not_found": "Элемент [N] не найден — страница изменилась. Сделай browser_read и возьми новый номер.",
        "no_work_tab": "Рабочая вкладка ещё не открыта — сначала browser_open.",
        "login_required": "Сайт просит войти. Попроси пользователя войти в рабочей вкладке и повтори.",
    }

    def _browser(self, action: str, args: dict) -> dict:
        result = self.browser.run(action, args)
        error = result.get("error")
        if error:
            raise ToolError(self.BROWSER_ERRORS.get(error, f"Браузер: {error}"))
        # Compact page snapshot: fewer tokens, easier for the model to act on.
        lines = []
        for item in result.get("elements") or []:
            if not isinstance(item, dict):
                continue
            kind = {"field": "поле", "link": "ссылка", "button": "кнопка"}.get(item.get("kind"), item.get("kind", ""))
            line = f"[{item.get('ref')}] {kind} «{str(item.get('label') or '').strip()[:80]}»"
            if item.get("value"):
                line += f" = {str(item['value'])[:60]}"
            if item.get("href") and kind == "ссылка":
                line += f" → {str(item['href'])[:120]}"
            lines.append(line)
        text = str(result.get("text") or "")
        page = {"url": result.get("url"), "title": result.get("title"), "text": text[:6000]}
        if len(text) > 6000:
            result["truncated"] = True
        if re.search(r"доступ запрещ", text, re.I):
            page["hint"] = ("На странице форма «Доступ запрещён». Как её пройти, описано в базе знаний: "
                            "search_knowledge_base «Доступ запрещён тикет».")
        if result.get("truncated"):
            page["note"] = "Текст обрезан. Используй browser_read с focus, чтобы увидеть нужную часть."
        if lines:
            page["elements"] = "\n".join(lines[:120])
        return page

    def _conversation_kb_scope(self, conversation_id: str) -> str | None:
        """Resolve the active conversation's project knowledge boundary.

        Empty scope intentionally preserves the existing global-search behavior.
        A configured scope is normalized as a directory prefix to avoid matching
        similarly named sibling folders (for example, North and Northwest).
        """
        if not conversation_id:
            return None
        try:
            with self.store._session() as db:
                row = db.execute(
                    """SELECT p.kb_scope
                       FROM conversations c
                       LEFT JOIN projects p ON p.id = c.project_id
                       WHERE c.id = ?""",
                    (conversation_id,),
                ).fetchone()
        except sqlite3.OperationalError:
            # ToolBox is also used in isolated/legacy contexts where the
            # Assistant-owned conversation schema may not have been created.
            return None
        if row is None:
            return None
        scope = str(row["kb_scope"] or "").strip().strip("/")
        return f"{scope}/" if scope else None

    def _kb_search(self, args: dict, conversation_id: str = "") -> dict:
        if self.vault is None:
            raise ToolError("База знаний не подключена")
        info = self.vault.describe()
        if not info.get("documents"):
            raise ToolError("База знаний пуста: пользователь ещё не подключил её или не синхронизировал. Скажи ему прямо: "
                            "«Подключите базу знаний: Память → База знаний → репозиторий и токен → Сохранить и синхронизировать». "
                            "Не делай вид, что инструкции нет.")
        scope = self._conversation_kb_scope(conversation_id)
        found = self.vault.search(str(args.get("query") or "")[:500], 6, scope=scope)
        if not found:
            items = info.get("items", [])
            if scope:
                items = [item for item in items if item["path"].startswith(scope)]
            documents = [f"{item['title']} — {item['path']}" for item in items[:60]]
            return {"results": [], "note": "По этим словам ничего не найдено. Вот все документы базы — открой подходящий "
                                           "через read_knowledge_document по пути:", "documents": documents}
        return {"results": [{"path": f["path"], "section": f["heading"], "text": f["content"][:1500]} for f in found]}

    def _kb_save_claims(self, args: dict) -> dict:
        if self.vault is None:
            raise ToolError("База знаний не подключена")
        from .kb import KnowledgeBaseError
        try:
            source_path = str(args.get("source_path") or "")
            project_scope = str(args.get("_project_scope") or "").strip().strip("/")
            if project_scope and not source_path.startswith(project_scope + "/"):
                raise ToolError("Источник находится за пределами базы знаний текущего проекта")
            return self.vault.save_claims(
                source_path,
                args.get("claims") if isinstance(args.get("claims"), list) else [],
                project_id=str(args.get("_project_id") or "") or None,
            )
        except KnowledgeBaseError as error:
            raise ToolError(str(error)) from None

    def _kb_list_claims(self, args: dict, conversation_id: str = "") -> dict:
        if self.vault is None:
            raise ToolError("База знаний не подключена")
        project_id = None
        if conversation_id:
            try:
                with self.store._session() as db:
                    row = db.execute("SELECT p.id FROM conversations c LEFT JOIN projects p ON p.id=c.project_id WHERE c.id=?",
                                     (conversation_id,)).fetchone()
                project_id = row["id"] if row else None
            except sqlite3.OperationalError:
                pass
        claims = self.vault.list_claims(project_id=project_id, limit=max(1, min(int(args.get("limit") or 30), 100)))
        return {"count": len(claims), "claims": claims}

    def _kb_prepare_synthesis(self, args: dict, conversation_id: str = "") -> dict:
        from .kb import KnowledgeBaseError
        if self.vault is None:
            raise ToolError("База знаний не подключена")
        project_id = None
        source_prefix = None
        if conversation_id:
            try:
                with self.store._session() as db:
                    row = db.execute(
                        "SELECT p.id AS project_id, p.kb_scope FROM conversations c "
                        "LEFT JOIN projects p ON p.id=c.project_id WHERE c.id=?", (conversation_id,)
                    ).fetchone()
                if row:
                    project_id = row["project_id"]
                    source_prefix = row["kb_scope"]
            except sqlite3.OperationalError:
                pass
        raw_context = args.get("context") if isinstance(args.get("context"), dict) else {}
        # The model cannot select or override project scope through tool arguments.
        context = {key: value for key, value in raw_context.items()
                   if str(key).strip().casefold() != "project_id"}
        try:
            return self.vault.prepare_synthesis(
                query=str(args.get("query") or ""),
                project_id=project_id,
                source_prefix=source_prefix,
                limit=max(1, min(int(args.get("limit") or 8), 12)),
                context=context,
            )
        except KnowledgeBaseError as error:
            raise ToolError(str(error)) from None

    def _kb_knowledge_map(self, args: dict, conversation_id: str = "") -> dict:
        if self.vault is None:
            raise ToolError("База знаний не подключена")
        project_id = None
        source_prefix = None
        if conversation_id:
            try:
                with self.store._session() as db:
                    row = db.execute(
                        "SELECT p.id AS project_id, p.kb_scope FROM conversations c "
                        "LEFT JOIN projects p ON p.id=c.project_id WHERE c.id=?", (conversation_id,)
                    ).fetchone()
                if row:
                    project_id = row["project_id"]
                    source_prefix = row["kb_scope"]
            except sqlite3.OperationalError:
                pass
        result = self.vault.knowledge_map(
            project_id=project_id, source_prefix=source_prefix,
            limit=max(1, min(int(args.get("limit") or 100), 200)),
        )
        return result

    def _kb_conflicts(self, args: dict, conversation_id: str = "") -> dict:
        if self.vault is None:
            raise ToolError("База знаний не подключена")
        limit = max(1, min(int(args.get("limit") or 20), 50))
        cases = self.vault.list_conflict_cases(limit=limit)
        project_id = None
        if conversation_id:
            try:
                with self.store._session() as db:
                    row = db.execute("SELECT project_id FROM conversations WHERE id=?", (conversation_id,)).fetchone()
                project_id = row["project_id"] if row else None
            except sqlite3.OperationalError:
                project_id = None
        if project_id:
            cases = [case for case in cases if case.get("scope", {}).get("project_id") == project_id]
        return {"count": len(cases), "cases": cases,
                "note": "Конфликты не разрешаются автоматически. Для решения покажи пользователю обе стороны и запроси явный выбор."}

    def _kb_decide_conflict(self, args: dict) -> dict:
        if self.vault is None:
            raise ToolError("База знаний не подключена")
        project_id = args.get("_project_id")
        if project_id:
            case = next((item for item in self.vault.list_conflict_cases(200)
                         if item["conflict_id"] == str(args.get("conflict_id") or "")), None)
            if case is None or case.get("scope", {}).get("project_id") != project_id:
                raise ToolError("Конфликт находится за пределами текущего проекта")
        from .kb import KnowledgeBaseError
        try:
            return self.vault.decide_conflict_case(
                str(args.get("conflict_id") or ""),
                str(args.get("decision") or ""),
                str(args.get("note") or ""),
            )
        except KnowledgeBaseError as error:
            raise ToolError(str(error)) from None

    def _kb_update(self, args: dict) -> dict:
        if self.vault is None:
            raise ToolError("База знаний не подключена")
        from .kb import KnowledgeBaseError
        try:
            return self.vault.update_document(str(args.get("path") or ""), str(args.get("text") or ""),
                                              (str(args.get("section")) if args.get("section") else None),
                                              str(args.get("mode") or "append"))
        except KnowledgeBaseError as error:
            raise ToolError(str(error)) from None

    def _kb_document(self, args: dict, conversation_id: str = "") -> dict:
        if self.vault is None:
            raise ToolError("База знаний не подключена")
        from .kb import KnowledgeBaseError
        try:
            document = self.vault.document(str(args.get("path") or "")[:300], (args.get("section") or None))
        except KnowledgeBaseError as error:
            raise ToolError(str(error)) from None
        scope = self._conversation_kb_scope(conversation_id)
        if scope and not document["path"].startswith(scope):
            raise ToolError("Документ находится за пределами базы знаний текущего проекта")
        return document

    def _shop_search(self, args: dict) -> dict:
        if self.web is None:
            raise ToolError("Поиск недоступен")
        query = re.sub(r"\s+", " ", str(args.get("query") or "")).strip()[:200]
        if not query:
            raise ToolError("Нужно описание товара")
        shop = args.get("shop") if args.get("shop") in SHOPS else "any"
        results = []
        domains = [SHOPS[shop]["domain"]] if shop != "any" else [s["domain"] for s in SHOPS.values()][:2]
        for domain in domains:
            try:
                for item in self.web.search(f"site:{domain} {query}", limit=8):
                    results.append({"title": item.get("title"), "url": item.get("url"), "snippet": item.get("excerpt", "")[:200]})
            except Exception:
                continue
        links = {name: info["search"] + quote(query) for name, info in SHOPS.items() if shop in ("any", name)}
        return {"results": results[:10], "shop_search_links": links,
                "note": "Если карточки не найдены, предложи пользователю ссылку на поиск в магазине."}


    def _prepare_task_plan(self, args: dict, conversation_id: str = "") -> dict:
        """Gather grounded planning context without saving or executing anything."""
        goal = str(args.get("query") or "").strip()
        if not goal or len(goal) > 2000:
            raise ToolError("Укажите цель задачи (до 2000 символов)")
        constraints = args.get("constraints")
        if not isinstance(constraints, list):
            constraints = []
        constraints = [str(item).strip()[:300] for item in constraints[:12]
                       if isinstance(item, (str, int, float)) and str(item).strip()]
        context = args.get("context") if isinstance(args.get("context"), dict) else {}
        skills = []
        if self.skills is not None:
            try:
                skills = self.skills.matching(goal + " " + " ".join(constraints), limit=3)
            except Exception:
                skills = []
        knowledge = {"status": "NOT_CONNECTED",
                     "note": "База знаний не подключена; не делай выводов о наличии или отсутствии правил."}
        if self.vault is not None:
            try:
                knowledge_query = " ".join([goal, *constraints])[:3000]
                knowledge = self._kb_prepare_synthesis(
                    {"query": knowledge_query, "context": context, "limit": 8}, conversation_id)
                knowledge = {"status": "READY", "packet": knowledge}
            except Exception as error:
                knowledge = {"status": "UNAVAILABLE", "note": str(error)[:240]}
        return {
            "goal": goal,
            "user_constraints": constraints,
            "relevant_approved_skills": skills,
            "knowledge_context": knowledge,
            "planning_contract": [
                "Разбей цель на минимально необходимые проверяемые этапы.",
                "Для каждого этапа укажи ожидаемый результат и способ проверки.",
                "Отделяй подтверждённые сведения от выводов и гипотез.",
                "Перечисли блокеры и неизвестные условия; задай один вопрос только если без ответа нельзя безопасно продолжить.",
                "Не выполняй необратимые действия без предусмотренного подтверждения пользователя.",
                "После действий проверь результат по исходной цели и сообщи, что DONE и NOT DONE."
            ],
            "side_effects": "NONE: только чтение контекста; план не сохранён, внешние действия не выполнялись."
        }

    def _create_plan(self, args: dict) -> dict:
        title = str(args.get("title") or "").strip()[:200]
        if not title:
            raise ToolError("Нужно название")
        task = self.store.create_task(title, str(args.get("details") or "")[:2000])
        return {"saved": task["title"]}

    def _learn_skill(self, args: dict) -> dict:
        if self.skills is None:
            raise ToolError("Навыки недоступны")
        title = str(args.get("title") or "").strip()[:80]
        when = str(args.get("when") or "").strip()[:240] or title
        steps = str(args.get("steps") or "").strip()[:1600]
        skill = self.skills.draft(str(uuid.uuid4()), title, ("Выучено в чате: " + when)[:200], steps, when)
        self.skills.approve(skill["id"])
        return {"learned_skill": {"id": skill["id"], "title": title}}

    SHEET_ERRORS = {
        "google_sheets_not_connected": "Google Sheets не подключён — попроси пользователя подключить в «Инструменты → Подключения».",
        "google_reauthorization_required": "Нужно заново подключить Google Sheets («Инструменты → Подключения»).",
        "google_no_access": "У аккаунта Google нет доступа к этой таблице.",
        "google_sheet_not_found": "Таблица не найдена — проверь ссылку.",
        "google_rate_limited": "Google временно ограничил запросы — подожди минуту и повтори.",
    }

    def _sheet_target(self, args: dict) -> tuple[str, str, str, int]:
        """(spreadsheet id, quoted A1 range, sheet title, first row) from loosely written arguments."""
        raw = str(args.get("spreadsheet") or "")
        sid = spreadsheet_id(raw)
        rng = str(args.get("range") or "").strip()
        sheet = str(args.get("sheet") or "").strip()
        if "!" in rng:
            sheet_part, cells = rng.rsplit("!", 1)
            sheet = sheet or sheet_part.strip().strip("'").replace("''", "'")
        elif re.fullmatch(r"\$?[A-Za-z]{1,3}\$?\d*(:\$?[A-Za-z]{1,3}\$?\d*)?", rng or "-"):
            cells = rng
        else:
            sheet, cells = sheet or rng, ""
        cells = cells or "A1:Z400"
        tabs = self.sheets.sheet_titles(sid)
        norm = lambda value: re.sub(r"[\s'\"«»]", "", str(value)).casefold()
        title = None
        if sheet:
            title = next((t["title"] for t in tabs if t["title"] == sheet), None) or \
                next((t["title"] for t in tabs if norm(t["title"]) == norm(sheet)), None) or \
                next((t["title"] for t in tabs if norm(sheet) and norm(sheet) in norm(t["title"])), None)
        if title is None:
            gid = re.search(r"[?#&]gid=(\d+)", raw)
            if gid:
                title = next((t["title"] for t in tabs if str(t["id"]) == gid.group(1)), None)
        if title is None:
            names = ", ".join(f"«{t['title']}»" for t in tabs[:40])
            raise ToolError(f"Лист «{sheet}» не найден. Листы в таблице: {names}" if sheet else
                            f"Укажи лист (sheet). Листы в таблице: {names}")
        first = re.match(r"\$?[A-Za-z]{1,3}\$?(\d+)", cells)
        return sid, "'" + title.replace("'", "''") + "'!" + cells, title, int(first.group(1)) if first else 1

    def _sheet_call(self, call):
        from .google_sheets import GoogleSheetsError
        if self.sheets is None:
            raise ToolError("Google Sheets не подключён")
        try:
            return call()
        except GoogleSheetsError as error:
            code = getattr(error, "code", str(error))
            from . import diagnostics
            diagnostics.record("sheet_tool_error", code)
            raise ToolError(self.SHEET_ERRORS.get(code, f"Google Sheets: {code}")) from None

    def _read_sheet(self, args: dict) -> dict:
        def read():
            sid, target, title, first = self._sheet_target(args)
            values = self.sheets.read_values(sid, target).get("values", [])
            return {"sheet": title, "range": target, "first_row": first,
                    "note": f"rows[0] — это строка {first} листа; строка N = rows[N-{first}].",
                    "rows": values[:300], "truncated": len(values) > 300}
        return self._sheet_call(read)

    def _write_sheet(self, args: dict) -> dict:
        values = args.get("values")
        if not isinstance(values, list) or not values or any(not isinstance(r, list) for r in values):
            raise ToolError("Нужна таблица значений")

        def write():
            sid, target, title, _ = self._sheet_target(args)
            current = self.sheets.read_values(sid, target, value_render_option="FORMULA").get("values", [])
            if any(isinstance(v, str) and v.startswith("=") for row in current for v in row):
                raise ToolError("В диапазоне есть формулы — запись отменена, чтобы их не сломать")
            written = self.sheets.write_values(sid, target, values)
            return {"updated_cells": written.get("updatedCells", 0), "range": target}
        return self._sheet_call(write)

    # ---- execution ------------------------------------------------------
    def run(self, name: str, args: dict, conversation_id: str) -> dict:
        """Return {"status": done|pending|ui|error, ...}."""
        tool = self.tools.get(name)
        if tool is None:
            return {"status": "error", "error": "Неизвестный инструмент"}
        if not isinstance(args, dict):
            args = {}
        if tool["risk"] == "safe":
            try:
                if name == "search_knowledge_base":
                    result = self._kb_search(args, conversation_id)
                elif name == "read_knowledge_document":
                    result = self._kb_document(args, conversation_id)
                elif name == "list_knowledge_conflicts":
                    result = self._kb_conflicts(args, conversation_id)
                elif name == "list_knowledge_claims":
                    result = self._kb_list_claims(args, conversation_id)
                elif name == "get_knowledge_map":
                    result = self._kb_knowledge_map(args, conversation_id)
                elif name == "prepare_knowledge_synthesis":
                    result = self._kb_prepare_synthesis(args, conversation_id)
                elif name == "prepare_task_plan":
                    result = self._prepare_task_plan(args, conversation_id)
                else:
                    result = tool["handler"](args)
                return {"status": "done", "result": result}
            except Exception as error:  # surfaced to the model, never crashes the chat
                return {"status": "error", "error": str(getattr(error, "code", "") or error)[:300]}
        if name == "save_knowledge_claims" and conversation_id:
            try:
                with self.store._session() as db:
                    project = db.execute(
                        "SELECT p.id AS project_id, p.kb_scope FROM conversations c "
                        "LEFT JOIN projects p ON p.id=c.project_id WHERE c.id=?", (conversation_id,)
                    ).fetchone()
                if project and project["project_id"]:
                    args["_project_id"] = project["project_id"]
                    args["_project_scope"] = str(project["kb_scope"] or "").strip().strip("/")
            except sqlite3.OperationalError:
                pass
        if name == "decide_knowledge_conflict" and conversation_id:
            try:
                with self.store._session() as db:
                    project = db.execute("SELECT project_id FROM conversations WHERE id=?", (conversation_id,)).fetchone()
                if project and project["project_id"]:
                    args["_project_id"] = project["project_id"]
            except sqlite3.OperationalError:
                pass
        action = {"id": str(uuid.uuid4()), "conversation_id": conversation_id, "message_id": None,
                  "tool": name, "arguments": json.dumps(args, ensure_ascii=False)[:200_000],
                  "summary": tool["summary"](args)[:300], "status": "pending" if tool["risk"] == "confirm" else "ui",
                  "result": None, "created_at": _now()}
        if tool["risk"] == "ui":
            action["result"] = json.dumps(tool["handler"](args), ensure_ascii=False)
        with self.store._session() as db:
            db.execute("""INSERT INTO pending_actions VALUES (:id,:conversation_id,:message_id,:tool,:arguments,
                          :summary,:status,:result,:created_at)""", action)
        return {"status": action["status"], "action": self.public(action)}

    @staticmethod
    def public(row: dict) -> dict:
        data = dict(row)
        try:
            data["arguments"] = json.loads(data["arguments"])
        except (ValueError, TypeError):
            data["arguments"] = {}
        try:
            data["result"] = json.loads(data["result"]) if data.get("result") else None
        except ValueError:
            pass
        return data

    def attach(self, action_ids: list[str], message_id: str) -> None:
        if action_ids:
            with self.store._session() as db:
                db.executemany("UPDATE pending_actions SET message_id = ? WHERE id = ?",
                               [(message_id, i) for i in action_ids])

    def get(self, action_id: str) -> dict | None:
        with self.store._session() as db:
            row = db.execute("SELECT * FROM pending_actions WHERE id = ?", (action_id,)).fetchone()
        return self.public(dict(row)) if row else None

    def decide(self, action_id: str, approve: bool) -> dict:
        with self.store._session() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT * FROM pending_actions WHERE id = ?", (action_id,)).fetchone()
            if row is None:
                raise ToolError("Действие не найдено")
            if row["status"] != "pending":
                return self.public(dict(row))
            db.execute("UPDATE pending_actions SET status = 'running' WHERE id = ?", (action_id,))
        row = dict(row)
        if not approve:
            status, result = "cancelled", {"message": "Отменено пользователем"}
        else:
            try:
                result = self.tools[row["tool"]]["handler"](json.loads(row["arguments"]))
                status = "done"
            except Exception as error:
                status, result = "failed", {"error": str(getattr(error, "code", "") or error)[:300]}
        with self.store._session() as db:
            db.execute("UPDATE pending_actions SET status = ?, result = ? WHERE id = ?",
                       (status, json.dumps(result, ensure_ascii=False), action_id))
        return self.get(action_id)

    def for_message(self, message_id: str) -> list[dict]:
        with self.store._session() as db:
            rows = db.execute("SELECT * FROM pending_actions WHERE message_id = ? ORDER BY created_at",
                              (message_id,)).fetchall()
        return [self.public(dict(r)) for r in rows]
