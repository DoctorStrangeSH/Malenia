"""Windows CI-only smoke test: launching Malenia twice activates one desktop instance."""
from __future__ import annotations

import argparse
import ctypes
from contextlib import contextmanager
from ctypes import wintypes
import os
import platform
import socket
import json
from urllib.request import ProxyHandler, build_opener, urlopen
import subprocess
import sys
import tempfile
import time
from pathlib import Path


def visible_window(process_id: int, close: bool = False) -> bool:
    user32 = ctypes.WinDLL('user32', use_last_error=True)
    callback_type = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    user32.GetWindowThreadProcessId.argtypes = (wintypes.HWND, ctypes.POINTER(wintypes.DWORD))
    user32.IsWindowVisible.argtypes = (wintypes.HWND,)
    user32.PostMessageW.argtypes = (wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)
    user32.PostMessageW.restype = wintypes.BOOL
    user32.GetWindowTextW.argtypes = (wintypes.HWND, wintypes.LPWSTR, ctypes.c_int)
    user32.EnumWindows.argtypes = (callback_type, wintypes.LPARAM)
    found = False

    @callback_type
    def visit(window, _):
        nonlocal found
        owner = wintypes.DWORD()
        user32.GetWindowThreadProcessId(window, ctypes.byref(owner))
        if owner.value == process_id and user32.IsWindowVisible(window):
            title = ctypes.create_unicode_buffer(256)
            user32.GetWindowTextW(window, title, 256)
            if 'Malenia' in title.value:
                found = True
                if close:
                    user32.PostMessageW(window, 0x0010, 0, 0)
        return True

    user32.EnumWindows(visit, 0)
    return found


def stop_owned(process: subprocess.Popen) -> None:
    if process.poll() is None:
        visible_window(process.pid, close=True)
    if process.poll() is None:
        process.kill()
    try:
        process.wait(timeout=10)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait(timeout=5)


def cleanup_workspace(directory: tempfile.TemporaryDirectory, attempts: int = 60) -> None:
    """Wait at most 15s for WebView2 to release its profile after window close.

    Use TemporaryDirectory's normal cleanup (including read-only handling). Never
    suppress a persistent lock or delete any other browser profile/process.
    """
    for attempt in range(attempts):
        try:
            directory.cleanup()
            return
        except PermissionError:
            if attempt == attempts - 1:
                raise
            time.sleep(0.25)


@contextmanager
def smoke_workspace():
    directory = tempfile.TemporaryDirectory(prefix='malenia-desktop-smoke-')
    try:
        yield directory.name
    except BaseException as primary:
        try:
            cleanup_workspace(directory)
        except OSError as cleanup_error:
            # Keep a real lifecycle failure visible instead of masking it with
            # a secondary profile-cleanup exception during stack unwinding.
            primary.add_note(f'Temporary profile cleanup also failed: {cleanup_error}')
        raise
    else:
        cleanup_workspace(directory)


def wait_for_agent(process: subprocess.Popen) -> None:
    opener = build_opener(ProxyHandler({}))
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError('Malenia exited before its agent was reachable')
        try:
            with opener.open('http://127.0.0.1:8765/health', timeout=1) as response:
                if json.load(response).get('service') == 'malenia-agent':
                    return
        except (OSError, ValueError):
            pass
        time.sleep(0.1)
    raise RuntimeError('Desktop did not automatically start its bundled agent')


def main() -> int:
    if sys.platform != 'win32' or os.environ.get('GITHUB_ACTIONS') != 'true':
        raise RuntimeError('Desktop instance smoke test runs only on an isolated Windows CI runner')
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('executable', type=Path)
    parser.add_argument('--perf-json', type=Path, help='Opt in to window/startup and idle resource measurements')
    args = parser.parse_args()
    executable = args.executable.resolve()
    if not executable.is_file():
        raise RuntimeError('Malenia desktop executable is missing')
    report = None
    if args.perf_json is not None:
        import psutil
        from desktop_perf_probe import binary_hash, measure_idle
    with smoke_workspace() as temporary:
        environment = os.environ.copy()
        environment['LOCALAPPDATA'] = temporary
        environment['APPDATA'] = temporary
        environment['WEBVIEW2_USER_DATA_FOLDER'] = str(Path(temporary) / 'webview-test')
        if args.perf_json is not None:
            # Do not mistake a pre-existing runtime for this build.
            with socket.socket() as test_socket:
                if test_socket.connect_ex(('127.0.0.1', 8765)) == 0:
                    raise RuntimeError('A process is already listening on the agent port')
        started = time.monotonic()
        first = subprocess.Popen([str(executable)], env=environment, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        second = None
        try:
            for _ in range(150):
                if first.poll() is not None:
                    raise RuntimeError('Malenia desktop exited before opening its window')
                if visible_window(first.pid):
                    break
                time.sleep(0.1)
            else:
                raise RuntimeError('Malenia window did not appear')
            if args.perf_json is not None:
                visible_ms = round(1000 * (time.monotonic() - started))
                wait_for_agent(first)
                ready_observed_ms = round(1000 * (time.monotonic() - started))
                observed = psutil.Process(first.pid)
                agent_binary = executable.parent / 'resources/malenia-agent/malenia-agent.exe'
                expected_agent = os.path.normcase(str(agent_binary.resolve()))
                if not any(os.path.normcase(child.exe()) == expected_agent for child in observed.children(recursive=True)):
                    raise RuntimeError('The responding agent is not from the measured desktop tree')
                time.sleep(5)
                report = {
                    'schema': 1,
                    'commit': os.environ.get('GITHUB_SHA'),
                    'desktop_sha256': binary_hash(executable),
                    'agent_sha256': binary_hash(agent_binary),
                    'windows_build': platform.version(),
                    'psutil_version': psutil.__version__,
                    'logical_cpus': psutil.cpu_count(),
                    'system_memory_mib': round(psutil.virtual_memory().total / 2**20),
                    'first_visible_window_ms': visible_ms,
                    'agent_ready_observed_after_window_ms': ready_observed_ms,
                    'visible_idle': measure_idle(observed, psutil),
                }
                if not visible_window(first.pid):
                    raise RuntimeError('Window disappeared during the visible benchmark')
            second = subprocess.Popen([str(executable)], env=environment, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            if second.wait(timeout=15) != 0:
                raise RuntimeError('Second desktop launch did not exit successfully')
            if first.poll() is not None or not visible_window(first.pid):
                raise RuntimeError('Original Malenia window was not retained')
            wait_for_agent(first)
            # Closing the window keeps Malenia in the tray; "--quit" really exits.
            visible_window(first.pid, close=True)
            time.sleep(2)
            if first.poll() is not None:
                raise RuntimeError('Closing the window must keep Malenia running in the tray')
            if visible_window(first.pid):
                raise RuntimeError('Closed window is still visible')
            if report is not None:
                time.sleep(5)
                report['tray_idle'] = measure_idle(observed, psutil)
                if visible_window(first.pid):
                    raise RuntimeError('Window reappeared during the tray benchmark')
            quitter = subprocess.Popen([str(executable), '--quit'], env=environment, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            quitter.wait(timeout=15)
            first.wait(timeout=15)
            for _ in range(50):
                try:
                    urlopen('http://127.0.0.1:8765/health', timeout=1).close()
                except OSError:
                    break
                time.sleep(0.1)
            else:
                raise RuntimeError('Agent remained running after closing the desktop window')
        finally:
            if second is not None:
                stop_owned(second)
            stop_owned(first)
    if report is not None:
        with args.perf_json.open('x', encoding='utf-8') as output:
            json.dump(report, output, ensure_ascii=False, indent=2)
            output.write('\n')
    print('PASS: single desktop instance, automatic agent start, close-to-tray, and agent stops on --quit.')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
