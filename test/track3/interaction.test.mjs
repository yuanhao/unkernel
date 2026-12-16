// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Yuanhao Li
// SOURCE_BUNDLE=... node --experimental-wasm-jspi --test test/track3/interaction.test.mjs
// Test with either comparison bundle. Neither requires a desktop image.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createKernel } from "../../js/node.ts";
import { KernelInstance } from "../../js/core/instance.ts";
import { trackInput } from "./interaction.mjs";

test("the interaction hint belongs to one VM and is optional", () => {
	const levels = [];
	const kernel = {};
	const hint = (n) => KernelInstance.prototype.setInteractionHint.call({ kernel }, n);
	hint(3);
	kernel.exports = {};
	hint(3);
	kernel.exports.kw_set_interactive = (level) => levels.push(level);
	for (const n of [-1, 0.1, 5, NaN, 1, 3, 0]) hint(n);
	kernel.result = { code: 0 };
	hint(2);
	assert.deepEqual(levels, [1, 3, 0]);
});

const kernel = process.env.SOURCE_BUNDLE;
for (const transport of ["inline", "shared", "messages"]) {
	test(`ARM64 shell responds across a hint and reset (${transport})`, { skip: !kernel, timeout: 90000 }, async (t) => {
		let output = "";
		const vm = await createKernel({
			kernel, cpus: 2, worker: transport !== "inline", shared: transport === "shared",
			onOutput: (b) => { output += Buffer.from(b).toString(); },
		});
		t.after(() => vm.stop({ reason: "test cleanup" }));
		const waitFor = async (re) => {
			for (let i = 0; i < 600; i++) {
				if (re.test(output)) return;
				await sleep(40);
			}
			assert.fail(`missing ${re} after ${output.length} bytes`);
		};
		assert.equal(vm.transport, transport);
		await waitFor(/base\x1b\[0m \S* # |⇒/);
		assert.equal(vm.stats().cpus, 2);
		for (const n of [3, 0]) {
			vm.setInteractionHint(n);
			vm.write(`echo level${n} $(uname -m)\n`);
			await waitFor(new RegExp(`level${n} aarch64`));
		}
		assert.equal(vm.stats().jit.failed, 0);
	});
}

test("trusted keys extend a burst until idle, blur or detach", () => {
	const levels = [], handlers = new Map(), pending = new Map();
	let seq = 0;
	const target = {
		addEventListener: (key, fn) => handlers.set(key, fn),
		removeEventListener: (key, fn) => { if (handlers.get(key) === fn) handlers.delete(key); },
		clearTimeout: (id) => pending.delete(id),
		setTimeout(fn, ms) { pending.set(++seq, { fn, ms }); return seq; },
	};
	const detach = trackInput(target, (n) => levels.push(n));
	const key = () => handlers.get("keydown")({ isTrusted: true });
	handlers.get("keydown")({ isTrusted: false });
	assert.deepEqual(levels, []);
	key();
	key();
	assert.deepEqual(levels, [3]);
	const fire = (ms) => {
		const [id, job] = [...pending].find(([, v]) => v.ms === ms);
		pending.delete(id);
		job.fn();
	};
	assert.deepEqual([...pending.keys()], [1, 3]);
	fire(2200);
	key();
	assert.deepEqual(levels, [3, 2]);
	assert.equal(pending.size, 1);
	fire(1800);
	key();
	fire(1800);
	assert.equal(pending.size, 0);
	key();
	handlers.get("blur")();
	assert.equal(pending.size, 0);
	key();
	detach();
	detach();
	assert.deepEqual(levels, [3, 2, 0, 3, 0, 3, 0, 3, 0]);
	assert.equal(handlers.size, 0);
	assert.equal(pending.size, 0);
});
