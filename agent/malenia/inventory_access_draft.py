"""Local wording for a genuine inventory request; never interacts with a form."""
from datetime import date, datetime
import re

ACCESS_REQUIRED_NOTE = "Страница требует обоснования доступа. Маления ничего не вводит и не отправляет."

_DATED_INVENTORY = re.compile(
    r"\b(?:по|из)\s+лист[ау]\s+(?:инвентаризации|инвенты)\s+от\s+"
    r"(\d{2}[.]\d{2}[.]\d{4}|\d{4}-\d{2}-\d{2})(?![\d.-])", re.I
)


def inventory_access_draft(order: str, request: str) -> str | None:
    """Only use a single explicit and valid inventory date supplied by the user."""
    if not re.fullmatch(r"[0-9]{8,20}", order):
        return None
    values = set(_DATED_INVENTORY.findall(request))
    if len(values) != 1:
        return None
    value = next(iter(values))
    try:
        when = datetime.strptime(value, "%d.%m.%Y").date() if "." in value else date.fromisoformat(value)
    except ValueError:
        return None
    return (f"Сверяю заказ № {order} по листу инвентаризации от {when:%d.%m.%Y}: "
            "нужно подтвердить наименование и вариант товара.")
