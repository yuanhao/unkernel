# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Yuanhao Li
"""Test register-slot addressing after memory64 lowering in a disposable Wasm module.

Use an unstripped kwemu harness or extracted SMP module. Requires WABT
wasm-objdump and Node with JSPI. Does not build or write a kernel bundle.
Retained custom sections may contain stale source locations. For timing only.
"""
import argparse
from collections import deque
import hashlib
import os
from pathlib import Path
import re
import subprocess


def leb(value):
    out = bytearray()
    while value >= 128:
        out.append(128 | (value & 127))
        value >>= 7
    out.append(value)
    return bytes(out)


def read_size(data, pos):
    value = 0
    for shift in range(0, 35, 7):
        byte = data[pos]
        pos += 1
        value |= (byte & 127) << shift
        if byte < 128 and value < 2**32:
            return value, pos
    raise ValueError("Invalid Wasm size")


def expressions(word, base, shift):
    """Two stack expressions with i64 locals and an i32 result."""
    w, x = (b'\x20' + leb(reg) for reg in (word, base))
    # wrap(((word >> shift) & 2040) + base)
    old = w + bytes([0x42, shift, 0x88, 0x42, 0xf8, 15, 0x83]) + x + bytes([0x7c, 0xa7])
    # wrap(base) + (wrap((word >> (shift + 3)) & 255) << 3)
    # This exposes one byte extract and a scaled index. Moving the wrap
    # before the add preserves the low 32 bits even for a wrapping address.
    new = x + bytes([0xa7]) + w + bytes([0x42, shift + 3, 0x88, 0x42, 0xff, 1, 0x83,
                                         0xa7, 0x41, 3, 0x74, 0x6a])
    return old, new


def find_sites(data, lines):
    # Match only complete instructions in a named interpreter function.
    # Also compare their raw bytes. Strings in data sections and subsets
    # of immediates must never be treated as instructions.
    sites = {}
    window = deque(maxlen=8)
    active = False
    for line in lines:
        if b'|' not in line:
            active = bool(re.fullmatch(rb'[0-9a-f]+ func\[\d+\] <(kw_run|user_mode_loop)>:', line.strip()))
            window.clear()
            continue
        if not active:
            continue
        left, right = line.split(b'|', 1)
        op = right.split()
        if not op:
            continue
        offset = int(left.split(b':')[0], 16)
        window.append((offset, op))
        if len(window) != 8 or op != [b'i32.wrap_i64']:
            continue
        args = [v for _, v in window]
        if [v[0] for v in args] != [b'local.get', b'i64.const', b'i64.shr_u', b'i64.const',
                                    b'i64.and', b'local.get', b'i64.add', b'i32.wrap_i64']:
            continue
        shift = int(args[1][1])
        if shift not in (5, 13, 21, 29, 37, 45, 53) or args[3][1] != b'2040':
            continue
        old, new = expressions(int(args[0][1]), int(args[5][1]), shift)
        start = window[0][0]
        if data[start:offset + 1] != old:
            raise ValueError("Unexpected register addressing bytes")
        sites[start] = (offset + 1, new)
    if not sites:
        raise ValueError("No matching register slots in a named CPU function")
    return sites


def rewrite(data, sites):
    """Apply edits only inside code bodies, updating both size prefixes."""
    if data[:8] != b'\0asm\1\0\0\0':
        raise ValueError("Expected Wasm")
    result = bytearray(data[:8])
    edits = iter(sorted(sites))
    index = next(edits, None)
    pos = 8
    while pos < len(data):
        size, start = read_size(data, pos + 1)
        end = start + size
        if end > len(data):
            raise ValueError("Truncated section")
        if data[pos] != 10:
            result.extend(data[pos:end])
        else:
            count, cursor = read_size(data, start)
            code = bytearray(data[start:cursor])
            for _ in range(count):
                length, left = read_size(data, cursor)
                cursor = left + length
                body = bytearray()
                while index is not None and index < cursor:
                    right, new = sites[index]
                    if not left <= index < right <= cursor:
                        raise ValueError("Overlapping edits or invalid function boundary")
                    body.extend(data[left:index])
                    body.extend(new)
                    left = right
                    index = next(edits, None)
                body.extend(data[left:cursor])
                code.extend(leb(len(body)))
                code.extend(body)
            if cursor != end:
                raise ValueError("Malformed code section")
            result.append(10)
            result.extend(leb(len(code)))
            result.extend(code)
        pos = end
    if index is not None:
        raise ValueError("Edit outside code")
    return bytes(result)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path)
    parser.add_argument('output', type=Path, help='new test-only Wasm file')
    options = parser.parse_args()
    data = options.source.read_bytes()
    objdump = os.environ.get('WASM_OBJDUMP', 'wasm-objdump')
    with subprocess.Popen([objdump, '-d', str(options.source.resolve())], stdout=subprocess.PIPE) as process:
        try:
            sites = find_sites(data, process.stdout)
        except Exception:
            process.kill()
            raise
        if process.wait():
            raise ValueError("WABT disassembly failed")
    result = rewrite(data, sites)
    subprocess.run([os.environ.get('NODE', 'node'), '--experimental-wasm-jspi', '-e',
                    'new WebAssembly.Module(require("node:fs").readFileSync(0))'],
                   input=result, check=True)
    with options.output.open('xb') as f:
        f.write(result)
    print(f'{len(sites)} register slots, SHA-256 {hashlib.sha256(result).hexdigest()}')


if __name__ == '__main__':
    main()
