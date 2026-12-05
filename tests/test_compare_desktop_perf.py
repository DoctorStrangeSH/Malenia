from copy import deepcopy
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "packaging"))
try:
    from compare_desktop_perf import ORDER, compare
finally:
    sys.path.pop(0)


BINARIES = {"before": "a" * 64, "after": "b" * 64}
HEAD = "c" * 40


def trial():
    amounts = [120, 110, 145, 130, 150, 140]
    samples = []
    for variant, memory in zip(ORDER, amounts):
        idle = dict(period_seconds=20, interval_seconds=1, complete_samples=21,
                    skipped_samples=0, cpu_covered_seconds=20,
                    private_commit_mib_median=memory, cpu_percent_of_one_core=0.9)
        samples.append((variant, {
            "schema": 1, "commit": HEAD, "desktop_sha256": BINARIES[variant],
            "agent_sha256": "f" * 64, "windows_build": "test", "logical_cpus": 4,
            "system_memory_mib": 16000, "psutil_version": "7.2.2",
            "first_visible_window_ms": 110, "agent_ready_observed_after_window_ms": 5000,
            "visible_idle": idle, "tray_idle": deepcopy(idle),
        }))
    return samples


class PairedBenchmark(unittest.TestCase):
    def test_baseline_candidate_pairs_keep_order_and_spread(self):
        result = compare(trial(), HEAD, BINARIES)
        series = result["metrics"]["tray_idle_private_commit_mib"]
        self.assertEqual(result["order"], ORDER)
        self.assertEqual(series["before"], {"median": 130, "min": 120, "max": 150})
        self.assertEqual(series["after"], {"median": 140, "min": 110, "max": 145})
        self.assertEqual(series["paired_delta_after_minus_before"],
                         {"median": -10, "min": -10, "max": 15})

    def test_refuses_wrong_binary_or_same_binary(self):
        t = trial()
        t[1][1]["desktop_sha256"] = BINARIES["before"]
        with self.assertRaisesRegex(ValueError, "exact executable"):
            compare(t, HEAD, BINARIES)
        with self.assertRaisesRegex(ValueError, "different desktop"):
            compare(trial(), HEAD, {"before": "same", "after": "same"})
        with self.assertRaisesRegex(ValueError, "exact executable"):
            compare(trial(), "wrong SHA", BINARIES)

    def test_refuses_agent_or_runner_mismatch(self):
        for field in ("agent_sha256", "windows_build", "logical_cpus", "psutil_version"):
            with self.subTest(field=field):
                t = trial()
                t[2][1][field] = "other"
                with self.assertRaisesRegex(ValueError, "runner"):
                    compare(t, HEAD, BINARIES)

    def test_refuses_partial_coverage_and_invalid_values(self):
        for field, value in (("cpu_covered_seconds", 5), ("complete_samples", 19),
                             ("skipped_samples", 2), ("period_seconds", 30)):
            with self.subTest(field=field):
                t = trial()
                t[0][1]["tray_idle"][field] = value
                with self.assertRaisesRegex(ValueError, "coverage"):
                    compare(t, HEAD, BINARIES)
        t = trial()
        t[0][1]["visible_idle"]["cpu_percent_of_one_core"] = float("nan")
        with self.assertRaisesRegex(ValueError, "Invalid measured value"):
            compare(t, HEAD, BINARIES)

    def test_refuses_reordered_or_incomplete_run(self):
        with self.assertRaisesRegex(ValueError, "alternating pairs"):
            compare(trial()[1:], HEAD, BINARIES)
        with self.assertRaisesRegex(ValueError, "alternating pairs"):
            compare(list(reversed(trial())), HEAD, BINARIES)
