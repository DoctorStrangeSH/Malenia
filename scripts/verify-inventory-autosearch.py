"""Exercise the real Python lookup using the actual extension DOM adapters."""
import json
import subprocess
from pathlib import Path

from malenia.inventory_lookup import inventory_lookup

ROOT = Path(__file__).resolve().parents[1]
ASGARD = "https://asgard.market.yandex-team.ru/"
TRACKER = "https://st.yandex-team.ru/search"
SOURCE = {"sheet_title": "03.10", "gid_selected": True, "values": [
    ["Дата выгрузки", "ID заказа", "Грузоместо", "Стоимость", "Статус"],
    ["2026-09-29", "00070000041", "00009172", 100, "В работе"],
]}


class FixtureBridge:
    def __init__(self, process, scenario):
        self.process, self.scenario, self.actions = process, scenario, []

    def run(self, action, args, **_):
        self.actions.append(action)
        self.process.stdin.write(json.dumps({"scenario": self.scenario, "action": action, "args": args}) + "\n")
        self.process.stdin.flush()
        return json.loads(self.process.stdout.readline())


with subprocess.Popen(["node", str(ROOT / "scripts/verify-inventory-autosearch.cjs")],
                      stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
                      encoding="utf-8", cwd=ROOT) as bridge:
    try:
        for scenario, outcome, should_check in [
            ("search-verb", "exact_match", True),
            ("outline-magnifier", "exact_match", True),
            ("clear-icon", "asgard_search_control_unconfirmed", False),
            ("delayed-enable", "exact_match", True),
            ("unhandled-enter", "asgard_search_control_unconfirmed", False),
            ("denied-before", "access_required", False),
        ]:
            browser = FixtureBridge(bridge, scenario)
            report = inventory_lookup(SOURCE, ASGARD, TRACKER, 0, browser, confirmed_year=2026)
            assert report["outcome"] == outcome, (scenario, report)
            assert report["tracker_checked"] is should_check, scenario
            assert report["read_only"] is True, scenario
            assert browser.actions == ["lookup_direct_asgard"] + (
                ["lookup_inventory_tracker"] if should_check else []), browser.actions
            if should_check:
                assert report["products"] == [{"ssku": "70001", "title": "Тестовый товар"}]
    finally:
        bridge.stdin.close()
        if bridge.wait(timeout=10) != 0:
            raise RuntimeError("Browser fixture process failed")

print("6 automatic Asgard -> Tracker fixture scenarios: no manual click, no write, stop on missing evidence.")
