// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Yuanhao Li
// Translate only sampled, file-backed, executable pages of the guest's
// Chromium ELF. Keep all pages, PCs, and translated bytes in memory.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const extract = String.raw`
import base64, json, os, sys, struct
name = "/usr/lib/chromium/chromium"
offsets = json.load(sys.stdin)
ranges = set()
with open(name, "rb") as binary:
    elf = binary.read(64)
    assert elf[:6] == b"\x7fELF\x02\x01" and struct.unpack_from("<H",elf,18)[0] == 183
    start, = struct.unpack_from("<Q",elf,32)
    width, count = struct.unpack_from("<HH",elf,54)
    for i in range(count):
        binary.seek(start + i * width)
        kind, flags, offset, addr, phys, size = struct.unpack("<IIQQQQ", binary.read(40))
        if kind == 1 and flags & 1:
            ranges.add((offset,offset + size))
    maps = set()
    for pid in os.listdir("/proc"):
        if not pid.isdigit(): continue
        try:
            with open("/proc/"+pid+"/maps") as f:
                for line in f:
                    fields = line.split()
                    if len(fields) != 6 or fields[-1] != name or 'x' not in fields[1]: continue
                    lo,hi = [int(x,16) for x in fields[0].split('-')]
                    off = int(fields[2],16)
                    maps.add((off,off + hi-lo,lo-off))
        except OSError: pass
    result = []
    for off in offsets:
        page = off & ~4095
        if not any(a <= page and page+4096 <= b for a,b in ranges): continue
        bases = sorted({base for lo,hi,base in maps if lo <= off < hi})
        if not bases: continue
        binary.seek(page)
        result.append([off,bases,base64.b64encode(binary.read(4096)).decode()])
    print(json.dumps(result))
`;

export async function collect(vm, sites) {
	const offsets = sites
		.filter((s) => s.path === "/usr/lib/chromium/chromium" && s.timeSamples > 0)
		.slice(0, 256)
		.map((s) => Number(s.off));
	const r = await vm.exec("python3", ["-c", extract], { input: JSON.stringify(offsets), signal: AbortSignal.timeout(60000) });
	if (r.exitCode) throw Error(String(r.stderr).slice(-600));
	const pages = JSON.parse(String(r.stdout));
	assert(pages.length > 0, "No live mappings of the sampled guest ELF");
	return pages;
}

export async function translator(path) {
	const { instance } = await WebAssembly.instantiate(readFileSync(path), {
		unkernel: {
			kw_host_jit_caps: () => 1 | 2 | 8 | 16 | 32 | 64 | 128 | 512,
			kw_host_jit_free() {
				throw Error("offline translator tried to release a slot");
			},
			kw_host_jit_compile() {
				throw Error("offline translator tried to install code");
			},
		},
	});
	const { inputPage, outputBytes, translate, memory } = instance.exports;
	const emit = (page, pc) => {
		assert.equal(page.length, 4096);
		new Uint8Array(memory.buffer, Number(inputPage()), 4096).set(page);
		const len = Number(translate(BigInt(pc)));
		return len ? Buffer.from(new Uint8Array(memory.buffer, Number(outputBytes()), len)) : null;
	};

	emit.immediates = () =>
		Array.from(new Uint32Array(memory.buffer, Number(instance.exports.offsets()), Number(instance.exports.count())));
	emit.guard = () =>
		new Uint32Array(memory.buffer, Number(instance.exports.guardWords()), Number(instance.exports.guardLength())).slice();
	return emit;
}

// Test-only exact PC cache. The caller supplies a private snapshot of one
// executable page. No module, memory, or guard is accepted from a guest.
// Each cache belongs to one translator configuration and one experiment.
export function recognize(emit) {
	const entries = new Map();
	const stats = { hits: 0, misses: 0, words: 0 };
	function get(page, pc) {
		assert(Buffer.isBuffer(page) && page.length === 4096 && !(page.buffer instanceof SharedArrayBuffer));
		if (!Number.isSafeInteger(pc) || pc < 0 || pc >= 2 ** 48 || pc % 4) return null;
		const prior = entries.get(pc);
		if (prior) {
			const { guard } = prior;
			let i = 0;
			while (i < guard.length && page.readUInt32LE(guard[i]) === guard[i + 1]) i += 2;
			if (i === guard.length) {
				stats.hits++;
				stats.words += i / 2;
				return prior.module;
			}
			entries.delete(pc);
		}
		stats.misses++;
		const bytes = emit(page, pc);
		if (!bytes) return null;
		const guard = emit.guard();
		assert(guard.length >= 2 && guard.length <= 128 && !(guard.length % 2));
		const module = new WebAssembly.Module(bytes);
		if (entries.size >= 1024) entries.delete(entries.keys().next().value);
		entries.set(pc, { guard, module });
		return module;
	}
	return { get, stats };
}
