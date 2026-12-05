"""Run a paired Malenia A/B benchmark using the isolated Windows smoke test."""
from __future__ import annotations

import argparse
import json
import math
import os
from pathlib import Path
from statistics import median
import subprocess
import sys
import tempfile

from desktop_perf_probe import binary_hash


BASELINE = "c45979ef1199810a5bf8690dcfa339ae5c4d26d8"
ORDER = ("before", "after", "after", "before", "before", "after")
METRICS = {
    "window_ms": ("first_visible_window_ms",),
    "agent_observed_ready_ms": ("agent_ready_observed_after_window_ms",),
    **{
        f"{phase}_{name}": (phase, key)
        for phase in ("visible_idle", "tray_idle")
        for name, key in (
            ("private_commit_mib", "private_commit_mib_median"),
            ("cpu_percent_of_one_core", "cpu_percent_of_one_core"),
        )
    },
}


def compare(reports, expected_commit, binaries):
    if tuple(label for label, _ in reports) != ORDER:
        raise ValueError("Expected three alternating pairs in the prescribed order")
    if len(set(binaries.values())) != 2:
        raise ValueError("Before and after must use different desktop executables")
    fields = ("windows_build", "logical_cpus", "system_memory_mib", "psutil_version", "agent_sha256")
    head = reports[0][1]
    for label, r in reports:
        if r["schema"] != 1 or r["commit"] != expected_commit or r["desktop_sha256"] != binaries[label]:
            raise ValueError("Report does not match the exact executable and workflow commit")
        if any(r[key] != head[key] for key in fields):
            raise ValueError("Reports differ in runner, instrumentation or packaged agent")
        for phase in ("visible_idle", "tray_idle"):
            item = r[phase]
            if (item["period_seconds"] != 20 or item["interval_seconds"] != 1
                    or item["complete_samples"] < 20 or item["skipped_samples"] > 1
                    or not 18 <= item["cpu_covered_seconds"] <= 22):
                raise ValueError(f"Insufficient or inconsistent sample coverage for {label}/{phase}")

    def value(report, keys):
        found = report
        for key in keys:
            found = found[key]
        if not isinstance(found, (int, float)) or not math.isfinite(found) or found < 0:
            raise ValueError("Invalid measured value")
        return found

    def stats(samples):
        return {"median": round(median(samples), 3), "min": min(samples), "max": max(samples)}

    metrics = {}
    for name, keys in METRICS.items():
        groups = {
            side: [value(data, keys) for label, data in reports if label == side]
            for side in ("before", "after")
        }
        deltas = [after - before for before, after in zip(groups["before"], groups["after"])]
        metrics[name] = {side: stats(xs) for side, xs in groups.items()}
        metrics[name]["paired_delta_after_minus_before"] = stats(deltas)
    return {
        "schema": 1,
        "baseline_source_sha": BASELINE,
        "candidate_source_sha": expected_commit,
        "desktop_sha256": binaries,
        "runner": {key: head[key] for key in fields},
        "order": ORDER,
        "metrics": metrics,
        "runs": [{"variant": label, "report": r} for label, r in reports],
    }


def main():
    if sys.platform != "win32" or os.environ.get("GITHUB_ACTIONS") != "true" or os.environ.get("RUNNER_OS") != "Windows":
        raise RuntimeError("Run this benchmark only on a disposable Windows CI runner")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("before", type=Path)
    parser.add_argument("after", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    variants = {"before": args.before.resolve(strict=True), "after": args.after.resolve(strict=True)}
    if args.output.exists():
        raise RuntimeError("An output report already exists")
    hashes = {label: binary_hash(exe) for label, exe in variants.items()}
    if len(set(hashes.values())) != 2:
        raise RuntimeError("Cannot compare byte-identical executables")
    with tempfile.TemporaryDirectory(prefix="malenia-perf-ab-") as temp:
        reports = []
        for index, label in enumerate(ORDER, start=1):
            item = Path(temp) / f"{index}.json"
            print(f"Pair run {index}/{len(ORDER)}: {label}", flush=True)
            subprocess.run(
                [sys.executable, str(Path(__file__).with_name("smoke_test_desktop_instance.py")),
                 str(variants[label]), "--perf-json", str(item)],
                check=True, timeout=150,
            )
            reports.append((label, json.loads(item.read_text(encoding="utf-8"))))
        result = compare(reports, os.environ["GITHUB_SHA"], hashes)
    with args.output.open("x", encoding="utf-8") as output:
        json.dump(result, output, ensure_ascii=False, indent=2)
        output.write("\n")


if __name__ == "__main__":
    main()
