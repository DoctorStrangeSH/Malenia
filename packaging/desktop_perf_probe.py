"""Small, opt-in performance probe for the isolated desktop smoke test.

The optional psutil dependency is not part of Malenia or its installer.
"""
from __future__ import annotations

import hashlib
from pathlib import Path
import statistics
import time


def process_sample(root, psutil):
    """Treat incomplete memory samples as measurements we cannot compare."""
    if not root.is_running():
        raise RuntimeError("The benchmark desktop process exited")
    counters = {}
    processes = [root, *root.children(recursive=True)]
    for process in processes:
        try:
            with process.oneshot():
                identity = (process.pid, process.create_time())
                memory = process.memory_info()
                cpu = process.cpu_times()
                # Windows exposes current private commit, not private resident bytes.
                private = getattr(memory, "private", None)
                if private is None:
                    raise RuntimeError("Private commit is unavailable on this system")
                counters[identity] = (memory.rss, private, cpu.user + cpu.system)
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            return None
    if not root.is_running():
        raise RuntimeError("The benchmark desktop process exited")
    return counters


def summarize(samples):
    if len(samples) < 2:
        raise RuntimeError("At least two complete samples are required")
    resident = [sum(row[0] for row in values.values()) for _, values in samples]
    committed = [sum(row[1] for row in values.values()) for _, values in samples]
    core_time = 0.0
    elapsed = 0.0
    coverage = 0
    for (before_time, before), (after_time, after) in zip(samples, samples[1:]):
        if before_time >= after_time:
            raise RuntimeError("Benchmark timestamps must increase")
        # No delta across PID reuse or process churn; count those gaps explicitly.
        if before.keys() != after.keys() or any(after[key][2] < before[key][2] for key in before):
            continue
        core_time += sum(after[key][2] - before[key][2] for key in before)
        elapsed += after_time - before_time
        coverage += 1
    return {
        "complete_samples": len(samples),
        "working_set_sum_mib_median": round(statistics.median(resident) / 2**20, 2),
        "private_commit_mib_median": round(statistics.median(committed) / 2**20, 2),
        "private_commit_mib_sampled_max": round(max(committed) / 2**20, 2),
        "processes_median": statistics.median(len(values) for _, values in samples),
        "cpu_percent_of_one_core": round(100 * core_time / elapsed, 2) if elapsed else None,
        "cpu_intervals": coverage,
        "cpu_covered_seconds": round(elapsed, 2),
    }


def measure_idle(root, psutil, *, seconds=20, interval=1):
    samples = []
    skipped = 0
    start = time.monotonic()
    for step in range(seconds // interval + 1):
        time.sleep(max(0, start + step * interval - time.monotonic()))
        snapshot = process_sample(root, psutil)
        observed = time.monotonic()
        if snapshot is None:
            skipped += 1
        else:
            samples.append((observed, snapshot))
    return {"period_seconds": seconds, "interval_seconds": interval, "skipped_samples": skipped,
            "observed_seconds": round(time.monotonic() - start, 2), **summarize(samples)}


def binary_hash(path: Path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()
