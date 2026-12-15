// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Yuanhao Li
// zig build a64-precompile, then BUNDLE=/path/to/unkernel.wasm node --test test/track3/track3.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { smpKernelFromBundle } from "../../js/core/kpatch.ts";
import { recognize, translator } from "./offline.mjs";
import { specialize, matchBias } from "./relocation.mjs";
import { experiments, variant, kernelFor } from "./variants.mjs";

test("stock round trip, all configurations validate, foreign kernel refused", { skip: !process.env.BUNDLE }, async () => {
	const b = Buffer.from(await smpKernelFromBundle(readFileSync(process.env.BUNDLE)));
	assert(variant(b).equals(b));
	const saved = process.env.SOURCE_BUNDLE;
	try {
		process.env.SOURCE_BUNDLE = process.env.BUNDLE;
		assert(b.equals(await kernelFor("source")));
	} finally {
		if (saved === undefined) delete process.env.SOURCE_BUNDLE;
		else process.env.SOURCE_BUNDLE = saved;
	}
	for (const [name, opts] of Object.entries(experiments)) {
		const candidate = variant(b, opts);
		assert.equal(candidate.equals(b), name === "stock", name);
		assert(WebAssembly.validate(candidate), name);
	}
	assert.throws(() => variant(b, { region: 0 }));
	b[0] ^= 1;
	assert.throws(() => variant(b));
});
const wasm = process.env.PRECOMPILE ?? "zig-out/bin/a64-precompile.wasm";
test("execute the same bound module at two PCs and compare to fresh code", async () => {
	const emit = await translator(wasm);
	const page = Buffer.alloc(4096);
	// mov x0,#1, add x0,x0,#2, bl .+0x1000. LR and the exit PC both depend on the mapping.
	[0xd2800020, 0x91000800, 0x94000400].forEach((w, i) => page.writeUInt32LE(w, 4 * i));
	const pc = 0x1000000000;
	assert.equal(emit(page, pc + 2), null);
	assert.equal(emit(page, 2 ** 48), null);
	const b = emit(page, pc),
		offsets = emit.immediates();
	const other = emit(page, pc + 4096);
	const t = specialize(b, offsets, other, 4096);
	assert(t);
	const memory = new WebAssembly.Memory({ initial: 256, maximum: 65536, shared: true });
	const table = new WebAssembly.Table({ initial: 0, element: "anyfunc" });
	const view = new DataView(memory.buffer);
	function call(module, slide) {
		const f = new WebAssembly.Instance(module, { env: { memory, table, slide } }).exports.f;
		new Uint8Array(memory.buffer, 4096, 1024).fill(0);
		f(4096n, 16384n, 8192n, 0n);
		return [0, 30, 32].map((i) => view.getBigUint64(4096 + i * 8, true));
	}
	for (const bias of [-8192, 0, 4096, 4096 * 17]) {
		const fresh = emit(page, pc + bias);
		assert.equal(matchBias(t, fresh), BigInt(bias));
		const result = call(t.module, BigInt(bias));
		assert.deepEqual(result, [3n, BigInt(pc + bias + 12), BigInt(pc + bias + 8 + 4096)]);
		assert.deepEqual(result, call(new WebAssembly.Module(fresh), 0n));
		const changed = Buffer.from(fresh);
		changed[changed.length - 2] ^= 1;
		assert.equal(matchBias(t, changed), null);
		const mismatch = Buffer.from(fresh);
		mismatch[t.slots[0].at + 1] ^= 1;
		assert.equal(matchBias(t, mismatch), null);
	}
});

test("a reused emitter decodes new words at a repeated PC and at a page boundary", async () => {
	const emit = await translator(wasm);
	const page = Buffer.alloc(4096);
	const pc = 0x1000000ffc;
	page.writeUInt32LE(0xd2800020, 4092); // mov x0,#1 at the last word
	const first = emit(page, pc);
	assert(first && WebAssembly.validate(first));
	page.writeUInt32LE(0xd28000e0, 4092); // mov x0,#7
	const second = emit(page, pc);
	assert(second && WebAssembly.validate(second));
	assert(!first.equals(second));
	page.writeUInt32LE(0xd2800020, 4092);
	assert.deepEqual(emit(page, pc), first);
});

test("recognize a compiled path before decoding and execute the retained module", async () => {
	const emit = await translator(wasm);
	let decodes = 0;
	const counted = Object.assign(
		(page, pc) => {
			decodes++;
			return emit(page, pc);
		},
		{ guard: emit.guard },
	);
	const { get, stats } = recognize(counted);
	const memory = new WebAssembly.Memory({ initial: 256, maximum: 65536, shared: true });
	const table = new WebAssembly.Table({ initial: 0, element: "anyfunc" });
	const result = (module) => {
		const f = new WebAssembly.Instance(module, { env: { memory, table } }).exports.f;
		f(4096n, 16384n, 8192n, 0n);
		return new DataView(memory.buffer).getBigUint64(4096, true);
	};
	const pc = 0x1000000000;
	const page = Buffer.alloc(4096);
	// B +8, an unreachable word, MOV X0,#1, BL to the next page.
	[0x14000002, 0, 0xd2800020, 0x94000400].forEach((w, i) => page.writeUInt32LE(w, i * 4));
	const first = get(page, pc);
	assert.deepEqual([...emit.guard()], [0, 0x14000002, 8, 0xd2800020, 12, 0x94000400]);
	page.writeUInt32LE(0xffffffff, 4);
	assert.equal(get(page, pc), first);
	assert.equal(result(get(page, pc)), 1n);
	assert.equal(decodes, 1);
	page.writeUInt32LE(0xd28000e0, 8); // change the branch target to MOV X0,#7
	assert.equal(result(get(page, pc)), 7n);
	assert.equal(decodes, 2);
	assert.notEqual(get(page, pc + 4096), first);
	assert.equal(decodes, 3);
	assert.equal(get(page, pc + 1), null);
	assert.equal(get(page, -4), null);
	assert.throws(() => get(Buffer.from(new SharedArrayBuffer(4096)), pc));
	assert.deepEqual(stats, { hits: 2, misses: 3, words: 6 });
});
