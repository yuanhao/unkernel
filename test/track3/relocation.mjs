// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Yuanhao Li
// Offline single-function modules only. kwemu records each i64.const
// boundary. Two independent emissions identify PC-relative constants.
// The live JIT still emits the entire candidate. Every byte must match
// after applying one page-aligned bias, including all branch targets.
// This measures reuse potential and does not avoid the cost of decoding.
const header = Buffer.from(
	"0061736d0100000001100260047e7e7e7e017e60037e7e7e017e02200203656e76066d656d6f727902030080800403656e76057461626c650170000003020100070501016600000a",
	"hex",
);
const globalImport = Buffer.from([3, 101, 110, 118, 5, 115, 108, 105, 100, 101, 3, 0x7e, 0]); // env.slide
function value(bytes, at) {
	let n = 0n;
	if (bytes[at] !== 0x42) return null;
	for (let i = 1; i <= 10; i++) {
		const b = bytes[at + i];
		if (b === undefined) return null;
		n |= BigInt(b & 127) << BigInt((i - 1) * 7);
		if (b < 128) return { n: BigInt.asIntN(7 * i, n), end: at + i + 1 };
	}
	return null;
}
function padded(n) {
	return Buffer.from([128 | (n & 127), 128 | ((n >>> 7) & 127), 128 | ((n >>> 14) & 127), 128 | ((n >>> 21) & 127), n >>> 28]);
}
// Each interval between immediate values is compared without hashing.
// If a LEB or module changes width, leave it to the regular compiler.
export function matchBias(template, bytes) {
	const { original, slots } = template;
	if (original.length !== bytes.length) return null;
	let prev = 0,
		bias;
	for (const { at, n, end } of slots) {
		if (!bytes.subarray(prev, at).equals(original.subarray(prev, at))) return null;
		const item = value(bytes, at);
		if (!item || item.end !== end) return null;
		bias ??= item.n - n;
		if (item.n - n !== bias || bias % 4096n !== 0n) return null;
		prev = end;
	}
	return bytes.subarray(prev).equals(original.subarray(prev)) ? bias : null;
}
export function specialize(original, offsets, other, delta) {
	if (!original.subarray(0, 72).equals(header) || original[77] !== 1 || original.length !== other.length) return null;
	const slots = [];
	let prev = 83;
	const pieces = [];
	for (const at of offsets) {
		if (at < prev) continue;
		const a = value(original, at),
			b = value(other, at);
		if (!a || !b || b.end !== a.end || b.n - a.n !== BigInt(delta)) continue;
		slots.push({ at, ...a });
		pieces.push(original.subarray(prev, a.end), Buffer.from([0x23, 0, 0x7c])); // global.get 0, i64.add
		prev = a.end;
	}
	if (!slots.length || matchBias({ original, slots }, other) !== BigInt(delta)) return null;
	pieces.push(original.subarray(prev));
	const body = Buffer.concat(pieces),
		prefix = Buffer.from(header.subarray(0, 60));
	prefix[27] += globalImport.length;
	prefix[28]++;
	const transformed = Buffer.concat([
		prefix,
		globalImport,
		header.subarray(60),
		padded(body.length + 6),
		Buffer.from([1]),
		padded(body.length),
		body,
	]);
	return { original, slots, module: new WebAssembly.Module(transformed) };
}
