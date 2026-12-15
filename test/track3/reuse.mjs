// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Yuanhao Li
// Lab-only Node preloader. Nothing enters persistent storage. Only immutable
// modules cross worker boundaries, never instances, guest memory or tables.
// A hash is an index, not an authorization to run code.
import { matchBias } from "./relocation.mjs";
import { isMainThread, getEnvironmentData, setEnvironmentData } from "node:worker_threads";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
const key = "kwemu-chromium-lab";
const limit = 32 * 1024 * 1024;
const hash = (b) => createHash("sha256").update(b).digest("base64");
const importedMemory = Buffer.from([3, 101, 110, 118, 6, 109, 101, 109, 111, 114, 121]);
const preload = process.execArgv.some((arg) => arg.endsWith("reuse.mjs"));
export function monitor() {
	const enabled = !!(process.env.REUSE || process.env.PRECOMPILE);
	if (enabled) assert(preload, "Pass --import ./test/track3/reuse.mjs to Node");
	const stats = new Uint32Array(new SharedArrayBuffer(24));
	const map = new Map(),
		templates = new Map();
	let used = 0;
	const record = process.env.REUSE === "train" ? new SharedArrayBuffer(limit + 4) : null;
	if (enabled) setEnvironmentData(key, { stats, record, local: process.env.REUSE === "local" });
	function seed(b) {
		const k = hash(b);
		if (map.has(k) || used + b.length > limit) return;
		used += b.length;
		const bytes = Uint8Array.from(b);
		map.set(k, { bytes, module: new WebAssembly.Module(bytes) });
	}
	return {
		snapshot: () => Array.from(stats),
		delta: (before) =>
			enabled
				? {
						cache: Object.fromEntries(
							["requests", "bytes", "hits", "hitBytes", "relocated", "relocatedBytes"].map((k, i) => [k, stats[i] - before[i]]),
						),
					}
				: {},
		seed,
		add(template) {
			const n = template.original.length;
			if (!templates.has(n)) templates.set(n, []);
			templates.get(n).push(template);
		},
		share() {
			const start = performance.now();
			if (record) {
				const len = Atomics.load(new Uint32Array(record, 0, 1), 0);
				const data = Buffer.from(record, 4, Math.min(limit, len));
				for (let i = 0; i + 4 <= data.length; ) {
					const n = data.readUInt32LE(i);
					i += 4;
					if (i + n > data.length) break;
					assert(n >= 8 && n <= 131072);
					seed(data.subarray(i, i + n));
					i += n;
				}
			}
			assert(map.size > 0, "No modules to share");
			setEnvironmentData(key, { stats, map, templates });
			console.log(
				JSON.stringify({ mode: "share", modules: map.size, bytes: used, shareMs: Math.round(performance.now() - start) }),
			);
		},
	};
}
const lab = !isMainThread && getEnvironmentData(key);
if (lab) {
	const { stats, map, record, local, templates } = lab;
	const slides = new WeakMap();
	// JitHost.compile immediately instantiates each returned module. Each
	// worker binds its own immutable slide. Never reuse an instance.
	if (templates?.size)
		WebAssembly.Instance = new Proxy(WebAssembly.Instance, {
			construct(Instance, args) {
				const [module, imports] = args;
				if (!slides.has(module)) return Reflect.construct(Instance, args);
				const slide = slides.get(module);
				slides.delete(module);
				return new Instance(module, { ...imports, env: { ...imports.env, slide } });
			},
		});
	const cache = map ?? new Map();
	const cursor = record && new Uint32Array(record, 0, 1);
	let used = 0;
	WebAssembly.Module = new Proxy(WebAssembly.Module, {
		construct(Module, args) {
			const b = args[0];
			if (!(b instanceof Uint8Array) || b.byteLength < 160 || b.byteLength > 131072 || b.buffer instanceof SharedArrayBuffer)
				return Reflect.construct(Module, args);
			const bytes = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
			if (!bytes.includes(importedMemory)) return new Module(b);
			Atomics.add(stats, 0, 1);
			Atomics.add(stats, 1, b.length);
			if (record) {
				const off = Atomics.add(cursor, 0, b.length + 4);
				if (off + b.length + 4 <= limit) {
					const dst = Buffer.from(record, 4 + off, b.length + 4);
					dst.writeUInt32LE(b.length);
					bytes.copy(dst, 4);
				}
				return new Module(b);
			}
			const k = hash(bytes),
				match = cache.get(k);
			if (match && bytes.equals(match.bytes)) {
				Atomics.add(stats, 2, 1);
				Atomics.add(stats, 3, b.length);
				return match.module;
			}
			for (const t of templates?.get(bytes.length) ?? []) {
				const slide = matchBias(t, bytes);
				if (slide === null) continue;
				slides.set(t.module, slide);
				Atomics.add(stats, 4, 1);
				Atomics.add(stats, 5, b.length);
				return t.module;
			}
			const module = new Module(b);
			if (local && used + b.length <= limit && cache.size < 1024) {
				cache.set(k, { bytes: Uint8Array.from(b), module });
				used += b.length;
			}
			return module;
		},
	});
}
