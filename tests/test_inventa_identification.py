import unittest

from malenia.inventa_identification import build_identification_queue


HEADER = ["Дата выгрузки", "ID заказа", "Грузоместо", "Стоимость", "Статус"]


def row(order, cargo, date="2026-09-29"):
    return [date, order, cargo, 100, "В работе"]


class IdentificationIntakeTests(unittest.TestCase):
    def test_selected_archive_sheet_maps_routes_and_preserves_zeros(self):
        result = build_identification_queue(
            [HEADER, row("00070000041", "00001"), row("LO-0002", "LO2"),
             row("LAAS-0003", "LAAS3"), row("PVZ_FBY_RET_0004", "")],
            "03.10", explicit_tab=True)
        self.assertEqual(result["summary"]["routes"], {"direct": 1, "lo": 1, "laas": 1, "return_box": 1})
        self.assertEqual([q["search_key"] for q in result["queue"]],
                         ["00070000041", "0002", "0003", "PVZ_FBY_RET_0004"])
        self.assertEqual(result["queue"][0], {
            "source_row": 2, "order_id": "00070000041", "cargo_place": "00001",
            "inventory_date": "2026-10-03", "route": "direct", "search_key": "00070000041"})
        self.assertIsNone(result["queue"][3]["cargo_place"])

    def test_blockers_do_not_guess_selected_sheet_year_or_columns(self):
        for rows, explicit, expected in (
            ([HEADER, row("00070000041", "001")], False, "select_tab"),
            ([HEADER, row("00070000041", "001"), row("00070000042", "002", "2025-09-29")],
             True, "unverified_date"),
            ([HEADER + ["ID заказа"], row("00070000041", "001")], True, "ambiguous_columns"),
        ):
            with self.subTest(expected=expected):
                result = build_identification_queue(rows, "03.10", explicit_tab=explicit)
                self.assertEqual(result["summary"]["blocker"], expected)
                self.assertFalse(result["queue"])

    def test_duplicates_unsafe_cargo_and_unknown_formats_stay_out(self):
        rows = [HEADER, row("00070000041", "001"), row("00070000041", "002"),
                row("???", "003"), row("00070000043", "A 004"), row("00070000044", 5),
                row("", "006")]
        result = build_identification_queue(rows, "03.10", explicit_tab=True)
        self.assertEqual(result["queue"], [])
        self.assertEqual(result["summary"]["reasons"], {"duplicate_order_id": 2,
            "unknown_order_format": 1, "missing_or_ambiguous_cargo": 2, "missing_exact_order": 1})
        self.assertEqual([r["source_row"] for r in result["review_rows"]], list(range(2, 8)))

    def test_confirmed_year_is_used_only_for_selected_sheet_and_does_not_override_verified_year(self):
        records = [HEADER, row("00070000041", "BOX1", "2025-09-29"),
                   row("00070000042", "BOX2", "2026-09-29")]
        report = build_identification_queue(records, "03.10 (Архив)", explicit_tab=True,
                                            confirmed_year=2026)
        self.assertEqual(report["summary"]["inventory_date"], "2026-10-03")
        self.assertEqual(report["summary"]["ready"], 2)
        self.assertFalse(build_identification_queue(records, "03.10", explicit_tab=False,
                                                    confirmed_year=2026)["queue"])
        with self.assertRaisesRegex(ValueError, "inventory_year_conflict"):
            build_identification_queue(records, "03.10.2025", explicit_tab=True, confirmed_year=2026)
        with self.assertRaisesRegex(ValueError, "inventory_year_conflict"):
            build_identification_queue(records[:2], "03.10", explicit_tab=True, confirmed_year=2026)
        for invalid in (True, "2026", 9999):
            with self.assertRaisesRegex(ValueError, "invalid_inventory_year"):
                build_identification_queue(records, "03.10", explicit_tab=True, confirmed_year=invalid)

    def test_entire_thousand_row_sheet_is_prepared_once(self):
        rows = [HEADER] + [row(f"{n:011d}", f"BOX-{n:04d}") for n in range(1, 1001)]
        result = build_identification_queue(rows, "03.10", explicit_tab=True)
        self.assertEqual(result["summary"]["ready"], 1000)
        self.assertEqual(result["summary"]["review"], 0)
        self.assertEqual(result["queue"][-1]["source_row"], 1001)
