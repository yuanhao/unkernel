// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Yuanhao Li
// Exact e33fa0c SMP-only equivalents of the fork's build options.
// Use on disposable boots only. Never write into a bundle or OPFS.
// warm and steady let the lab vary page admission and the post-warmup
// threshold without changing kwemu defaults.
import { readFileSync } from "node:fs";
import { smpKernelFromBundle } from "../../js/core/kpatch.ts";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
export function variant(
	bytes,
	{ narrowAddress = false, targets = 16, warm = 2, threshold = 131072, steady = threshold, grow = 32768, region = 16 } = {},
) {
	assert.equal(
		createHash("sha256").update(bytes).digest("hex"),
		"eb96c54d2a0bc77cf40681dd35ba35fab7f95b76a37b3678c8702f0ef27b05ea",
	);
	const b = Buffer.from(bytes);
	assert([0, 1, 2, 3, 4, 6].includes(warm));
	assert([1, 2, 4, 8, 16].includes(region));
	assert([2048, 8192, 32768, 49152].includes(grow));
	for (const i of [7393274, 7602400, 7612093, 7612120]) {
		assert.equal(b.readUInt32LE(i), 0x08808041);
		const v = i >= 7612093 ? steady : threshold;
		assert([16384, 32768, 65536, 131072, 262144, 524288].includes(v));
		b[i + 3] = v >> 14;
	}
	assert.equal(b.subarray(154408, 154411).toString("hex"), "410276");
	b[154409] = warm;
	assert.equal(b.subarray(7393745, 7393753).toString("hex"), "4290808080808020");
	b[7393746] = 128 | region;
	b[7393751] = 128 | ((grow >> 3) & 127);
	b[7393752] = grow >> 10;
	assert(WebAssembly.validate(b));
	return indirect(narrowAddress ? narrow(b) : b, targets);
}

function narrow(b) {
	const result = Buffer.from(b);
	// e33fa0c SMP builds memory32. Emit an i32 load at alignment 2
	// instead of an i64 load at alignment 3. Wrap before adding.
	for (const [pos, want, code] of [
		[0x79ed99, "4129", "4128"],
		[0x79edd0, "4103", "4102"],
		[0x79ef09, "41fc00", "41a701"],
		[0x79ef48, "41a701", "41ea00"],
	]) {
		assert.equal(result.subarray(pos, pos + want.length / 2).toString("hex"), want);
		Buffer.from(code, "hex").copy(result, pos);
	}
	assert(WebAssembly.validate(result));
	return result;
}

function indirect(b, targets) {
	const result = Buffer.from(b);
	assert([0, 1, 16].includes(targets));
	const p = 0x75ad85;
	assert.equal(result.subarray(p, p + 11).toString("hex"), "2002a72903082207500d03");
	assert.equal(result.subarray(0x75ada0, 0x75adaa).toString("hex"), "2007200542017c220552");
	if (targets === 0) Buffer.from("420001010101", "hex").copy(result, p);
	if (targets === 1) Buffer.from("4201", "hex").copy(result, 0x75ada0);
	assert(WebAssembly.validate(result));
	return result;
}

export const experiments = {
	stock: {},
	four: { region: 4 },
	eight: { region: 8 },
	solo: { region: 1 },
	narrow: { narrowAddress: true },
	four32: { region: 4, narrowAddress: true },
	oneTarget: { targets: 1 },
	noTargets: { targets: 0 },
	fourOne: { region: 4, targets: 1 },
	fourZero: { region: 4, targets: 0 },
	twoZero: { region: 2, targets: 0 },
	twoLate: { region: 2, targets: 0, threshold: 262144 },
	fourLate: { region: 4, targets: 0, threshold: 262144 },
	fourLater: { region: 4, targets: 0, threshold: 524288 },
	wide: { warm: 4 },
	tight: { warm: 0 },
	eager: { grow: 2048 },
	dual: { threshold: 262144, steady: 65536 },
	reverse: { threshold: 32768, steady: 262144 },
	spread: { warm: 4, grow: 8192, threshold: 262144 },
	bold: { warm: 6, threshold: 65536 },
	mild: { warm: 3 },
};
// "source" is an explicit path through either benchmark for a locally
// built bundle. Never apply the pinned offset experiments to that kernel.
export async function kernelFor(name) {
	if (name === "source") {
		assert(process.env.SOURCE_BUNDLE, "Set SOURCE_BUNDLE to a trusted local build");
		const source = await smpKernelFromBundle(readFileSync(process.env.SOURCE_BUNDLE), { verify: true });
		assert(source && WebAssembly.validate(source), "Expected a valid SMP kernel");
		return source;
	}
	assert(Object.hasOwn(experiments, name), "unknown Track 3 experiment");
	const smp = await smpKernelFromBundle(readFileSync(process.env.BUNDLE));
	assert(smp, "expected the pinned UP + SMP bundle");
	return Uint8Array.from(variant(smp, experiments[name]));
}
