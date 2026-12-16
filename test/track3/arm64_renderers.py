# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Yuanhao Li
"""Opt-in experiment for one Chromium instance in a disposable Linux VM.

Pass its browser PID, not the PID of a launcher or renderer. Use for a single
foreground app. Stop with SIGINT/SIGTERM to restore the previous CPU sets.
"""
import argparse
import errno
import os
from pathlib import Path
import signal
import threading

PROC = Path('/proc')
BROWSERS = {'chromium', 'chrome', 'CrBrowserMain'}
RENDERERS = {'chromium', 'chrome', 'CrRendererMain'}


def process(pid):
    # /proc/PID/stat uses a parenthesized comm, which may contain a ')'.
    tail = (PROC / str(pid) / 'stat').read_bytes().rsplit(b') ', 1)[1].split()
    return int(tail[1]), int(tail[19]), int(tail[36])  # parent, start ticks, last CPU


def arguments(pid):
    return (PROC / str(pid) / 'cmdline').read_bytes().replace(b'\0', b' ').split()


def name(pid):
    return (PROC / str(pid) / 'comm').read_text(errors='replace').strip()


class RendererLocality:
    """Keep the main thread of each new renderer on its current guest CPU."""

    def __init__(self, browser):
        self.browser = browser
        self.start = process(browser)[1]
        if name(browser) not in BROWSERS or any(a.startswith(b'--type=') for a in arguments(browser)):
            raise ValueError('Expected the main Chromium browser PID')
        self.original = {}
        self.changed = 0
        self.restored = 0

    def _belongs(self, pid):
        visited = set()
        while pid > 1 and pid not in visited:
            if pid == self.browser:
                return process(pid)[1] == self.start
            visited.add(pid)
            pid = process(pid)[0]
        return False

    @staticmethod
    def _expected(exc):
        # Exits, restricted /proc, and CPUs removed from a cpuset while
        # scanning are recoverable. Surface other kernel errors.
        return exc.errno in (errno.ESRCH, errno.ENOENT, errno.EPERM, errno.EACCES, errno.EINVAL)

    def scan(self):
        try:
            if process(self.browser)[1] != self.start:
                return False
        except (FileNotFoundError, ProcessLookupError):
            return False
        live = set()
        for entry in PROC.iterdir():
            if not entry.name.isdecimal():
                continue
            pid = int(entry.name)
            try:
                if name(pid) not in RENDERERS or b'--type=renderer' not in arguments(pid):
                    continue
                _, started, cpu = process(pid)
                key = (pid, started)
                live.add(key)
                if key in self.original or not self._belongs(pid):
                    continue
                allowed = os.sched_getaffinity(pid)
                if len(allowed) <= 1 or cpu not in allowed:
                    continue
                if process(pid)[1] != started:
                    continue
                os.sched_setaffinity(pid, {cpu})
                self.original[key] = (allowed, cpu)
                self.changed += 1
            except OSError as exc:
                if not self._expected(exc):
                    raise
        for key in list(self.original):
            if key not in live:
                self._restore(key)
        return True

    def _restore(self, key):
        pid, started = key
        old, selected = self.original.pop(key)
        try:
            if process(pid)[1] == started and os.sched_getaffinity(pid) == {selected}:
                os.sched_setaffinity(pid, old)
                self.restored += 1
        except OSError as exc:
            if not self._expected(exc):
                raise

    def close(self):
        for key in list(self.original):
            self._restore(key)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('browser', type=int)
    args = parser.parse_args()
    stop = threading.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, lambda *_: stop.set())
    if not hasattr(os, "sched_setaffinity"):
        parser.error("Linux CPU affinity support required")
    local = RendererLocality(args.browser)
    try:
        while not stop.is_set() and local.scan():
            stop.wait(2)
    finally:
        local.close()


if __name__ == '__main__':
    main()
