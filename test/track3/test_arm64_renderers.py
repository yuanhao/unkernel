# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Yuanhao Li
"""Local CPU placement tests with a simulated Linux /proc."""
import errno
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import arm64_renderers as affinity


class PlacementTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.masks = {}
        self.changes = []
        for obj, attr, value in [
            (affinity, 'PROC', self.root),
            (affinity.os, 'sched_getaffinity', lambda pid: self.masks[pid].copy()),
            (affinity.os, 'sched_setaffinity', self.change),
        ]:
            mock = patch.object(obj, attr, value, create=True)
            mock.start()
            self.addCleanup(mock.stop)
        self.task(10, 1, 'CrBrowserMain', b'--app=about:blank')
        self.task(12, 10, 'chromium', b'--type=zygote')
        self.task(13, 12)
        self.local = affinity.RendererLocality(10)

    def change(self, pid, mask):
        self.changes.append((pid, mask))
        self.masks[pid] = mask

    def task(self, pid, parent, comm='CrRendererMain', arg=b'--type=renderer',
             cpu=2, born=100, mask=None):
        d = self.root / str(pid)
        d.mkdir(exist_ok=True)
        (d / 'comm').write_text(comm + '\n')
        (d / 'cmdline').write_bytes(b'/bin/chromium\0' + arg + b'\0')
        tail = ['S'] + ['0'] * 40
        tail[1], tail[19], tail[36] = map(str, (parent, born, cpu))
        (d / 'stat').write_text(f"{pid} (a) b) " + ' '.join(tail))
        self.masks[pid] = {0, 1, 2, 3} if mask is None else mask

    def test_scoped_to_the_supplied_browser(self):
        self.task(14, 10, 'chrome', b'--type=gpu-process')
        self.task(20, 1, 'chrome', b'--app=about:blank')
        self.task(21, 20)
        self.task(22, 10, 'other')
        self.task(23, 12, mask={2})
        self.task(24, 12, mask={1, 3})
        self.task(25, 26)
        self.task(26, 25)
        self.assertTrue(self.local.scan())
        self.assertTrue(self.local.scan())
        self.assertEqual(self.changes, [(13, {2})])
        self.local.close()
        self.assertEqual(self.masks[13], {0, 1, 2, 3})
        self.assertEqual(self.local.restored, 1)
        self.assertRaises(ValueError, affinity.RendererLocality, 13)
        self.assertRaises(ValueError, affinity.RendererLocality, 12)

    def test_new_renderer_and_external_change(self):
        self.local.scan()
        self.masks[13] = {3}
        self.task(19, 12, cpu=1, mask={0, 1})
        self.local.scan()
        self.assertEqual(self.changes, [(13, {2}), (19, {1})])
        self.local.close()
        self.local.close()
        self.assertEqual(self.masks[19], {0, 1})
        self.assertEqual(self.masks[13], {3})
        self.assertEqual(self.local.restored, 1)

    def test_pid_reuse_and_exit(self):
        self.local.scan()
        self.task(13, 1, born=105, mask={2})
        self.local.scan()
        self.task(13, 10, born=106, cpu=0)
        self.local.scan()
        (self.root / '13' / 'stat').unlink()
        self.task(10, 1, 'CrBrowserMain', b'--app=new', born=500)
        self.assertFalse(self.local.scan())
        self.local.close()
        self.assertEqual(self.changes, [(13, {2}), (13, {0})])
        (self.root / '10' / 'stat').unlink()
        self.assertFalse(self.local.scan())

    def test_scheduling_race_and_unrelated_io_failure(self):
        with patch.object(affinity.os, 'sched_setaffinity', side_effect=OSError(errno.EINVAL, 'CPU offline')):
            self.assertTrue(self.local.scan())
        self.assertFalse(self.local.original)
        with patch.object(affinity.os, 'sched_getaffinity', side_effect=OSError(errno.EIO, 'error')):
            self.assertRaises(OSError, self.local.scan)
        self.local.scan()
        self.assertEqual(self.local.changed, 1)


if __name__ == '__main__':
    unittest.main()
