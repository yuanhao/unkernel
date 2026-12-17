# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Yuanhao Li
"""Run with python3 -m unittest discover -s test/track3 -p test_arm64_slots.py."""
import os
import subprocess
import unittest

from arm64_slots import expressions, find_sites, leb, rewrite


def sized(data):
    return leb(len(data)) + data


def fixture(shift, padding=0):
    # One exported i32 function of two i64 parameters. The name in this
    # fixture's synthetic objdump lines is intentionally separate.
    old, new = expressions(0, 1, shift)
    head = (b'\0asm\1\0\0\0' + b'\x01' + sized(bytes([1, 96, 2, 126, 126, 1, 127]))
            + b'\x03' + sized(bytes([1, 0])) + b'\x07' + sized(bytes([1, 1, 120, 0, 0])))
    # A custom section contains the same bytes. It must remain identical.
    tail = b'\0' + sized(b'\x01d' + old)

    def module(expr):
        body = b'\0' + b'\x01' * padding + expr + b'\x0b'
        return head + b'\x0a' + sized(b'\x01' + sized(body)) + tail

    return module(old), module(new)


def dump(start, shift):
    lines = [b'000005 func[0] <kw_run>:']
    for pos, mnemonic in [(0, 'local.get 0'), (2, f'i64.const {shift}'), (4, 'i64.shr_u'),
                          (5, 'i64.const 2040'), (8, 'i64.and'), (9, 'local.get 1'),
                          (11, 'i64.add'), (12, 'i32.wrap_i64')]:
        lines.append(f'{start+pos:x}: | {mnemonic}'.encode())
    return lines


class SlotTest(unittest.TestCase):
    def test_sizes_and_address_calculation(self):
        for shift in range(5, 54, 8):
            # Two cases straddle the section and function LEB size changes.
            for padding in (0, 109, 112):
                src, expected = fixture(shift, padding)
                sites = find_sites(src, dump(src.index(expressions(0, 1, shift)[0]), shift))
                self.assertEqual(rewrite(src, sites), expected)
            # Execute both Wasm expressions against a mathematical oracle.
            subprocess.run([os.environ.get('NODE', 'node'), '-e', """
              const [old, changed, shift] = process.argv.slice(1);
              const functions = [old, changed].map(code =>
                new WebAssembly.Instance(new WebAssembly.Module(Buffer.from(code, 'hex'))).exports.x);
              for (let i=0n; i<256n; i++) {
                const s = BigInt(shift) + 3n;
                const w = (-1n & ~(255n << s)) | (i << s);
                for (const base of [0n, 123n, 0xfffffff8n, 0x7fffffffffffffffn, -8n]) {
                  const value = Number(BigInt.asIntN(32, base + i * 8n));
                  for (const fn of functions) if (fn(w,base) !== value) throw Error('bad offset');
                }
              }
            """, src.hex(), expected.hex(), str(shift)], check=True)

    def test_reject_unexpected_input(self):
        data, _ = fixture(5)
        index = data.index(expressions(0, 1, 5)[0])
        lines = dump(index, 5)
        with self.assertRaises(ValueError):
            find_sites(data, [b'000005 func[0] <other>:', *lines[1:]])
        with self.assertRaises(ValueError):
            find_sites(data, dump(index, 13))
        with self.assertRaises(ValueError):
            rewrite(data, {index: (len(data), b'')})
        with self.assertRaises(ValueError):
            rewrite(data, {len(data) - 1: (len(data), b'')})
