from contextlib import nullcontext
import importlib.util
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import patch


_spec = importlib.util.spec_from_file_location(
    "desktop_perf_probe", Path(__file__).resolve().parents[1] / "packaging/desktop_perf_probe.py")
probe = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(probe)


class Gone(Exception):
    pass


class Denied(Exception):
    pass


LIB = SimpleNamespace(NoSuchProcess=Gone, AccessDenied=Denied)


class Process:
    def __init__(self, pid=1, *children, running=True, denied=False, private=3):
        self.pid = pid
        self.descendants = children
        self.running = running
        self.denied = denied
        self.private = private

    def is_running(self):
        return self.running

    def children(self, *, recursive):
        assert recursive
        return self.descendants

    def oneshot(self):
        return nullcontext()

    def create_time(self):
        return 2.0

    def memory_info(self):
        if self.denied:
            raise Denied()
        return SimpleNamespace(rss=4, private=self.private)

    def cpu_times(self):
        return SimpleNamespace(user=1.5, system=0.5)


class PerfProbe(unittest.TestCase):
    def test_scoped_tree(self):
        sample = probe.process_sample(Process(1, Process(4)), LIB)
        self.assertEqual(sample, {(1, 2.0): (4, 3, 2.0), (4, 2.0): (4, 3, 2.0)})

    def test_reject_partial_metrics(self):
        self.assertIsNone(probe.process_sample(Process(1, Process(5, denied=True)), LIB))
        with self.assertRaisesRegex(RuntimeError, 'exited'):
            probe.process_sample(Process(running=False), LIB)
        with self.assertRaisesRegex(RuntimeError, 'Private commit'):
            probe.process_sample(Process(private=None), LIB)

    def test_medians_cpu_and_pid_reuse(self):
        mib = 2 ** 20
        old = (2, 1)
        new = (2, 30)
        result = probe.summarize([
            (0., {old: (100*mib, 80*mib, 1.)}),
            (2., {old: (120*mib, 90*mib, 2.)}),
            (3., {new: (200*mib, 110*mib, 8.)}),
        ])
        self.assertEqual(result['private_commit_mib_median'], 90)
        self.assertEqual(result['private_commit_mib_sampled_max'], 110)
        self.assertEqual(result['working_set_sum_mib_median'], 120)
        self.assertEqual(result['cpu_percent_of_one_core'], 50)
        self.assertEqual(result['cpu_covered_seconds'], 2)
        self.assertEqual(result['cpu_intervals'], 1)

    def test_missing_interval_is_not_zero_load(self):
        result = probe.summarize([(1., {(2, 1): (0, 0, 0)}), (2., {(2, 2): (0, 0, 0)})])
        self.assertIsNone(result['cpu_percent_of_one_core'])
        self.assertEqual(result['cpu_intervals'], 0)
        with self.assertRaisesRegex(RuntimeError, 'At least two'):
            probe.summarize([])

    def test_sampling_tracks_missing_snapshots_and_duration(self):
        clock = [0.]
        row = {(1, 2.0): (4, 3, 2.0)}
        with patch.object(probe.time, 'monotonic', side_effect=lambda: clock[0]), \
             patch.object(probe.time, 'sleep', side_effect=lambda delay: clock.__setitem__(0, clock[0] + delay)), \
             patch.object(probe, 'process_sample', side_effect=[row, None, row]):
            result = probe.measure_idle(Process(), LIB, seconds=2, interval=1)
        self.assertEqual(result['skipped_samples'], 1)
        self.assertEqual(result['complete_samples'], 2)
        self.assertEqual(result['observed_seconds'], 2)
