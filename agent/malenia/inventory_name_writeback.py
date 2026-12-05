"""Write only a proven title or a bounded review note on the chosen inventory row."""
from __future__ import annotations

from threading import Lock

from .google_sheets import GoogleSheetsError
from .inventa import _norm, detect_header, header_matches
from .inventa_identification import build_identification_queue
from .inventa_writeback import row_identity

_LOCK = Lock()
_REVIEW_MULTIPLE = "Не установлено: в заказе несколько товаров, связь с грузоместом не подтверждена."


def _cell_context(source, row, field, year):
    if (source.get("gid_selected") is not True or type(source.get("sheet_id")) is not int
            or source["sheet_id"] < 0 or not isinstance(source.get("spreadsheet_id"), str)
            or not isinstance(source.get("sheet_title"), str)):
        raise ValueError("naming_source_changed")
    values = source["values"]
    queue = build_identification_queue(values, source["sheet_title"], explicit_tab=True,
                                       confirmed_year=year)["queue"]
    entry = next((r for r in queue if r["source_row"] == row and r["route"] == "direct"), None)
    if entry is None:
        raise ValueError("naming_source_changed")
    header, columns = detect_header(values)
    candidates = header_matches(values[header], field)
    exact = {"name": "наименование", "comment": "комментарий"}[field]
    if len(candidates) != 1 or _norm(values[header][candidates[0]]) != exact:
        raise ValueError("naming_column_unconfirmed")
    column = candidates[0] + 1
    if not 1 <= column <= 26 or not header+2 <= row <= 5000:
        raise ValueError("naming_column_unconfirmed")
    return (source["spreadsheet_id"], source["sheet_id"], source["sheet_title"], header, column, entry,
            row_identity(source, {k: v+1 for k,v in columns.items()}, row))


def save_inventory_product(sheets, source, report, *, inventory_year=None):
    """Use only the authenticated lookup's own report, never a title supplied by the UI."""
    row = report.get("source_row")
    products = report.get("products")
    if type(row) is not int or not isinstance(products, list) or not products:
        return "name_not_confirmed"
    field = "name" if len(products) == 1 else "comment"
    value = products[0]["title"] if field == "name" else _REVIEW_MULTIPLE
    if (not isinstance(value, str) or not 1 <= len(value) <= 360 or value.startswith("=")
            or any(ord(char) < 32 or ord(char) == 127 for char in value)):
        return "name_not_confirmed"
    with _LOCK:
        try:
            snapshot = _cell_context(source, row, field, inventory_year)
            book, sid, title, _, column, _, _ = snapshot
            url = f"https://docs.google.com/spreadsheets/d/{book}/edit?gid={sid}"
            fresh = sheets.read_active_sheet(url, str(sid))
            if _cell_context(fresh, row, field, inventory_year) != snapshot:
                return "naming_source_changed"
            escaped = title.replace("'", "''")
            rng = f"'{escaped}'!{chr(64+column)}{row}"
            if len(fresh["values"][row-1]) >= column:
                cell = fresh["values"][row-1][column-1]
                if cell not in ("", None) and cell != value:
                    return "naming_existing_value" if field == "name" else "naming_existing_comment"
            exact = sheets.read_values(book, rng, value_render_option="FORMULA")["values"]
            if len(exact) > 1 or (exact and len(exact[0]) > 1):
                return "naming_source_changed"
            current = exact[0][0] if exact and exact[0] else None
            if isinstance(current, str) and current.startswith("="):
                return "naming_formula_protected"
            if current == value:
                return "name_already_recorded" if field == "name" else "review_already_noted"
            if current not in ("", None):
                return "naming_existing_value" if field == "name" else "naming_existing_comment"
            if field == "comment":
                original_name = _cell_context(source, row, "name", inventory_year)
                if _cell_context(fresh, row, "name", inventory_year) != original_name:
                    return "naming_source_changed"
                name_column = original_name[4]
                name_cell = sheets.read_values(book, f"'{escaped}'!{chr(64+name_column)}{row}",
                                                value_render_option="FORMULA")["values"]
                if name_cell and name_cell[0] and name_cell[0][0] not in ("", None):
                    return "naming_existing_value"
        except ValueError as error:
            code = str(error)
            return code if code in {"naming_column_unconfirmed", "naming_source_changed"} else "naming_source_changed"
        except GoogleSheetsError:
            return "naming_source_changed"
        try:
            # Grid update targets the stable sheet ID and touches only userEnteredValue,
            # preserving formatting and verifying the returned literal grid value.
            sheets.write_verified_inventory_cells(book, sid, title, [{"row": row, "column": column, "value": value}])
        except GoogleSheetsError:
            return "naming_write_unconfirmed"
    return "name_saved" if field == "name" else "review_note_saved"
