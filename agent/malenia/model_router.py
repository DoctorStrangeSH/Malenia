"""Local model selection. No network calls, saved prompts or model-generated routing."""
from __future__ import annotations

import re
from collections.abc import Iterable


SOL, LUNA, TERRA, ASTRA = "gpt-6.2-sol", "gpt-6-luna", "gpt-6.1-terra", "gpt-6.3-astra"
MINI, GPT54 = "gpt-5.4-mini", "gpt-5.4"
_LEVELS = ("none", "low", "medium", "high", "xhigh", "max")

# Standard short-context text rates, in billionths of a dollar per token
# (input, cached input, output). https://developers.openai.com/api/docs/pricing
_MODELS = {
    SOL: ("GPT-6.2 Sol", _LEVELS[1:], (2_000, 100, 10_000)),
    LUNA: ("GPT-6 Luna", _LEVELS, (100, 10, 500)),
    TERRA: ("GPT-6.1 Terra", _LEVELS, (1_000, 50, 5_000)),
    ASTRA: ("GPT-6.3 Astra", _LEVELS[1:], (8_000, 400, 40_000)),
    MINI: ("GPT-5.4 mini", _LEVELS[:-1], (750, 75, 4_500)),
    GPT54: ("GPT-5.4", _LEVELS[:-1], (2_500, 250, 15_000)),
}
RATES = {key: value[2] for key, value in _MODELS.items()}
EFFORTS = {key: value[1] for key, value in _MODELS.items()}


def catalog() -> list[dict]:
    """Public picker data. Filtering by key stays separate from capabilities."""
    return [
        {"id": key, "name": name, "efforts": list(levels),
         "input_price": rates[0] / 1000, "output_price": rates[2] / 1000}
        for key, (name, levels, rates) in _MODELS.items()
    ]


# Keep preference order independent of the order returned by GET /models.
# Prefer a cheaper fallback to upgrading a mundane task to the flagship.
_ORDER = {
    LUNA: (LUNA, MINI, TERRA, SOL, GPT54, ASTRA),
    TERRA: (TERRA, MINI, SOL, GPT54, LUNA, ASTRA),
    SOL: (SOL, GPT54, TERRA, MINI, LUNA, ASTRA),
    ASTRA: (ASTRA, SOL, GPT54, TERRA, MINI, LUNA),
}

_CONTINUE = re.compile(
    r"^(?:продолж\w*|дальше|поехали|ещ[её]|давай|сделай так же|continue|go on|keep going|more)\W*$")
_GREETING = re.compile(
    r"^(?:привет\w*|здравствуй\w*|доброе утро|добрый (?:день|вечер)|спасибо|как дела|"
    r"hi|hello|hey|thanks|thank you)(?:\W+(?:маления|malenia))?(?:\W+(?:как дела|how are you))?\W*$")
_ROUTINE = re.compile(
    r"\b(?:классифицир|сгруппир|разнеси по|распредел\w* по категори|сортир|отсортир|"
    r"извлек|вытащи|выпиши|выдели главн|резюмир|подытож|суммариз|сводк|кратк\w* (?:итог|переска|излож)|"
    r"кратк\w* резюме|саммари|маркируй|classif|categorize|summari|summary|tl;dr|extract|"
    r"group by|sort\b|label\b)")
_WRITING = re.compile(
    r"\b(?:письм|пост\b|сообщени|перефраз|перепиш|отредакт|редактур|перевед|"
    r"исправь (?:грамматик|опечат|ошибки в тексте)|улучши текст|напиши текст|"
    r"сократи|сочини|стихотворени|статью|rewrite|rephrase|edit\b|proofread|"
    r"translate|draft|email|letter|copywriting|write (?:an? )?(?:poem|story|message|post|article))")
_CODE = re.compile(
    r"\b(?:код[аеу]?\b|скрипт|функци|запрос sql|отлад|рефактор|баг\b|"
    r"code\b|script\b|programming|debug|refactor|function\b|python|sql\b|javascript|typescript)")
_ANALYSIS = re.compile(
    r"\b(?:проанализир|анализ|сравни|сопостав|проверь|найди (?:ошиб|аномал|причин)|"
    r"рассчитай|посчитай|разбер|analy[sz]|compare|calculate|investigate|diagnose|audit)")
_DEEP = re.compile(
    r"\b(?:глубок\w* (?:разбор|анализ|исследован)|глубоко (?:разбер|проанализир)|"
    r"первопричин|расслед\w* (?:инцидент|сбой|причин)|математическ\w* доказательств|"
    r"докажи (?:теорем|корректност)|root cause|deep (?:analysis|dive|research)|formal proof|"
    r"prove (?:that|theorem|correctness))")
_SYSTEM = re.compile(
    r"\b(?:архитектур|распредел[её]нн|микросервис|отказоустойчив|"
    r"architecture|distributed system|microservice|fault toleran)")
_DESIGN = re.compile(
    r"\b(?:спроектир|разработ|создай|сравни|предложи|оптимизир|переработ|design|develop|compare|optimi[sz])")


def _intent(messages: list[dict], instructions: str) -> tuple[str, str, str]:
    # history.js separates attached content using this exact marker. Do not
    # route from filenames, file data, or model replies. A bare "continue"
    # inherits the last substantive user task, but a new request starts fresh.
    task = ""
    for msg in reversed(messages):
        if msg["role"] == "user":
            task = msg["content"].partition("\n\nВложение ")[0].strip().casefold()
            if not _CONTINUE.fullmatch(task):
                break
    if _GREETING.fullmatch(task):
        return LUNA, "none", "Короткий ответ"
    # An explicit request takes precedence over a reusable instruction.
    for text in (task, instructions.casefold()):
        if _DEEP.search(text) or (_SYSTEM.search(text) and _DESIGN.search(text)):
            return ASTRA, "high", "Углублённый разбор"
        if _ROUTINE.search(text) and not _ANALYSIS.search(text):
            return LUNA, "low", "Обработка и сводка данных"
        if _CODE.search(text):
            return SOL, "medium", "Работа с кодом"
        if _WRITING.search(text):
            return TERRA, "low", "Работа с текстом"
        if _ANALYSIS.search(text):
            return SOL, "medium", "Анализ и расчёты"
    return SOL, "medium", "Универсальная задача"


def _depth(model: str, suggested: str) -> str:
    levels = EFFORTS[model]
    return suggested if suggested in levels else levels[0]


def auto_effort(model: str, messages: list[dict], instructions: str) -> str:
    """Pick only the reasoning level when the user selected a specific model."""
    if model not in EFFORTS:
        raise ValueError("Неизвестная модель.")
    return _depth(model, _intent(messages, instructions)[1])


def choose(messages: list[dict], instructions: str, available: Iterable[str],
           effort: str = "auto") -> tuple[str, str, str]:
    """Choose one eligible model and a supported level before any paid call."""
    if effort != "auto" and effort not in _LEVELS:
        raise ValueError("Неизвестная глубина рассуждений.")
    eligible = set(available)
    preferred, suggested, reason = _intent(messages, instructions)
    for model in _ORDER[preferred]:
        if model not in eligible or (effort != "auto" and effort not in EFFORTS[model]):
            continue
        if model != preferred:
            reason += " · запасная модель"
        return model, _depth(model, suggested) if effort == "auto" else effort, reason
    raise ValueError("Нет доступной модели с выбранной глубиной рассуждений.")
