// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Yuanhao Li
// Run from the fork with Node 24, BUNDLE=/path/to/e33fa0c/unkernel.wasm
// DISTRO=/path/to/arch-next.erofs node --experimental-wasm-jspi --import
// ./test/track3/reuse.mjs test/track3/bench.mjs four
// PROFILE=1 for tier deltas, REUSE=local REPEATS=2 for two guest processes,
// REUSE=train for separate VMs or PRECOMPILE=zig-out/bin/a64-precompile.wasm
// after zig build a64-precompile. REBASE=1 prepares translations 17
// pages away from the original mapping to test rebinding on a real VM.
// KW_JIT_CHAIN=0 and KW_JIT_V2=1 are
// independent controls. RECOGNIZE=1 with PRECOMPILE runs an isolated
// cold/warm replay of sampled pages without starting a second VM.
// All runs use a fresh, disposable guest overlay.
// Use variant source with SOURCE_BUNDLE=/path/to/local/unkernel.wasm
// to run a source build directly. Both kernel builds must use the same flags.
import { createKernel } from "../../js/node.ts";
import { resolve } from "node:path";
import { cpus } from "node:os";
import { kernelFor } from "./variants.mjs";
import { collect, recognize, translator } from "./offline.mjs";
import { specialize, matchBias } from "./relocation.mjs";
import { monitor } from "./reuse.mjs";

function workload() {
	const rows = Array.from({ length: 4000 }, (_, i) => ({ id: i, title: "Item " + i, rank: (i * 173) % 4093 }));
	const payload = JSON.stringify(rows);
	const rounds = [];
	let check = 0;
	for (let n = 0; n < 4; n++) {
		const t = performance.now();
		for (let i = 0; i < 10; i++) {
			const items = JSON.parse(payload)
				.filter((row) => row.rank % 3 !== 0)
				.sort((a, b) => a.rank - b.rank);
			for (const row of items) check = (check + row.title.toLowerCase().length + row.id) | 0;
		}
		const mid = performance.now();
		let x = n;
		for (let i = 0; i < 1000000; i++) x = (Math.imul(x ^ i, 16777619) + 1) | 0;
		check ^= x;
		rounds.push([Math.round(mid - t), Math.round(performance.now() - mid)]);
	}
	return { rounds, check };
}
const reference = workload().check;

function hostBusyPercent(before, after) {
	if (!before.length || before.length !== after.length) return null;
	let total = 0,
		idle = 0;
	for (const [i, cpu] of after.entries()) {
		for (const key of ["user", "nice", "sys", "idle", "irq"]) {
			const elapsed = cpu.times[key] - before[i].times[key];
			if (!Number.isFinite(elapsed) || elapsed < 0) return null;
			total += elapsed;
			if (key === "idle") idle += elapsed;
		}
	}
	return total ? Math.round((1000 * (total - idle)) / total) / 10 : null;
}

const variant = process.argv[2] || "stock",
	mode = process.env.PROFILE ? "profile" : "time";
const kernel = await kernelFor(variant);
const counts = monitor();
const threads = +(process.env.CPUS || 4);
const repeats = Number(process.env.REPEATS ?? 1);
if (!Number.isSafeInteger(repeats) || repeats < 1) throw Error("REPEATS must be a positive integer");
if (!Number.isInteger(threads) || threads < 2 || threads > 8) throw Error("Choose 2 to 8 CPUs for the SMP kernel");
async function run(mode) {
	const vm = await createKernel({
		kernel,
		distro: resolve(process.env.DISTRO),
		worker: true,
		shm: true,
		cpus: threads,
		memoryMiB: 1536,
		profile: mode === "profile" ? { insns: 1000000 } : undefined,
	});
	if (vm.stats().cpus !== threads || !vm.stats().jit.enabled) {
		await vm.stop();
		throw Error("Unexpected vCPU count or JIT unavailable");
	}
	async function sh(cmd, input) {
		const r = await vm.exec("bash", ["-ec", "set -o pipefail; export XDG_RUNTIME_DIR=/tmp/xdg LC_ALL=C; cd /tmp; " + cmd], {
			input,
			signal: AbortSignal.timeout(120000),
		});
		if (r.exitCode) throw Error(String(r.stderr).slice(-600) + " " + cmd.slice(0, 120));
		return String(r.stdout).trim();
	}
	async function phase(name, cmd, expected) {
		const before = mode === "profile" ? await vm.profile() : counts.snapshot();
		const host = cpus(),
			a = vm.stats().jit,
			cpu = process.cpuUsage(),
			start = performance.now();
		const out = await sh(cmd);
		const ms = Math.round(performance.now() - start),
			usage = process.cpuUsage(cpu),
			b = vm.stats().jit;
		if (out !== String(expected)) throw Error(name + " got " + out.slice(-200) + " expected " + expected);
		if (b.failed !== a.failed || b.refused !== a.refused) throw Error("Translation failure");
		const row = { mode, variant, name, threads, guestTier: process.env.SPARK === "1" ? "sparkplug" : "default" };

		if (mode === "profile") {
			const after = await vm.profile();
			row.totals = Object.fromEntries(Object.keys(after.totals).map((k) => [k, after.totals[k] - before.totals[k]]));
			row.tiers = {};
			for (const [snap, sign] of [
				[before, -1],
				[after, 1],
			])
				for (const sample of snap.rows)
					for (const [tier, n] of Object.entries(sample.tiers ?? {})) row.tiers[tier] = (row.tiers[tier] ?? 0) + sign * n;
		} else
			Object.assign(row, counts.delta(before), {
				ms,
				cpuMs: Math.round((usage.user + usage.system) / 1000),
				busy: hostBusyPercent(host, cpus()),
				compiled: b.compiled - a.compiled,
				freed: b.freed - a.freed,
				bytes: b.bytes - a.bytes,
				compileMs: Math.round(b.compileMs - a.compileMs),
			});
		console.log(JSON.stringify(row));
	}

	try {
		await sh(
			`mkdir -m700 xdg
sed -i '/^--password-store=/d' ~/.config/chromium-flags.conf
echo --password-store=basic >> ~/.config/chromium-flags.conf
cat >index.html`,
			`<script>const run=${workload.toString()};
fetch("/gate").then(async r=>{await r.text(); for(let i=0;i<3;i++){
  const result=run();if(result.check!==${reference}) throw Error("checksum");
  await fetch("/ok"+i);
}})</script>`,
		);
		await sh(
			"cat >gate.py",
			`from http.server import HTTPServer,SimpleHTTPRequestHandler
from pathlib import Path
import time
class Handler(SimpleHTTPRequestHandler):
    def do_GET(self):
        if self.path == '/':
            return super().do_GET()
        if self.path == '/gate':
            Path('ready').touch()
            while not Path('go').exists(): time.sleep(.01)
        elif self.path in ('/ok0','/ok1','/ok2'):
            Path(self.path[1:]).touch()
        self.send_response(204)
        self.end_headers()
server=HTTPServer(('127.0.0.1',8765),Handler)
Path('listening').touch()
server.serve_forever()`,
		);
		const wait = (file) => `for i in {1..1000}; do if test -f ${file}; then break; fi; sleep .05; done; test -f ${file}`;
		await sh("python3 gate.py </dev/null >/tmp/gate.log 2>&1 & " + wait("listening"));
		const extra = process.env.SPARK === "1" ? "--js-flags=--always-sparkplug " : "";
		for (let run = 0; run < repeats; run++) {
			if (run) await sh("rm -f ready go ok0 ok1 ok2");
			await phase(
				"chromium-start",
				"chromium --headless=new " +
					extra +
					"--user-data-dir=/tmp/app" +
					run +
					" http://127.0.0.1:8765/ </dev/null >/tmp/chrome.log 2>&1 & " +
					wait("ready"),
				"",
			);
			await phase("chromium-script", "touch go; " + wait("ok2") + "; test -f ok0 && test -f ok1", "");
		}
		if (mode === "profile" && process.env.PRECOMPILE) return await collect(vm, (await vm.profile()).sites);
	} finally {
		// Finish recording on every vCPU before handing modules to a new VM.
		await vm.stop();
	}
}
if (process.env.PRECOMPILE) {
	const pages = await run("profile");
	const start = performance.now(),
		translate = await translator(process.env.PRECOMPILE);
	if (process.env.RECOGNIZE === "1") {
		const corpus = pages.flatMap(([off, bases, data]) =>
			bases.map((base) => ({ pc: base + off, page: Buffer.from(data, "base64") })),
		);
		const cache = recognize(translate);
		const again = (page, pc) => {
			const bytes = translate(page, pc);
			return bytes && new WebAssembly.Module(bytes);
		};
		let success;
		function measure(lookup) {
			const begin = performance.now();
			let compiled = 0;
			for (const { page, pc } of corpus) if (lookup(page, pc)) compiled++;
			const elapsed = performance.now() - begin;
			success ??= compiled;
			if (!success || success !== compiled) throw Error("Inconsistent offline replay");
			return elapsed;
		}
		const coldMs = measure(cache.get);
		const freshMs = [],
			guardMs = [];
		for (let i = 0; i < 6; i++) {
			if (!(i % 2)) freshMs.push(measure(again));
			guardMs.push(measure(cache.get));
			if (i % 2) freshMs.push(measure(again));
		}
		console.log(JSON.stringify({ mode: "recognize", success, coldMs, freshMs, guardMs, ...cache.stats }));
	} else await prepare(translate, pages, start);
} else if (process.env.REUSE === "train") {
	await run("record");
	counts.share();
	await run("time");
} else await run(mode);

async function prepare(translate, pages, start) {
	let relocatable = 0,
		translated = 0,
		moved = 0,
		different = 0;
	for (const [off, bases, data] of pages) {
		const page = Buffer.from(data, "base64");
		for (const base of bases) {
			const mapped = base + off;
			const delta = mapped < 2 ** 47 ? 4096 : -4096;
			const pc = process.env.REBASE === "1" ? mapped + delta * 17 : mapped;
			const bytes = translate(page, pc);
			if (!bytes) continue;
			counts.seed(bytes);
			translated++;
			const offsets = translate.immediates();

			const relocated = translate(page, pc + delta);
			if (relocated) {
				moved++;
				different += !bytes.equals(relocated);
				const t = specialize(bytes, offsets, relocated, delta);
				if (t) {
					const third = translate(page, pc + delta * 11);
					if (third && matchBias(t, third) === BigInt(delta * 11)) {
						counts.add(t);
						relocatable++;
					}
				}
			}
		}
	}
	if (!translated) throw Error("No valid translations");
	console.log(
		JSON.stringify({
			mode: "offline",
			rebased: process.env.REBASE === "1",
			sites: pages.length,
			translated,
			moved,
			different,
			relocatable,
			prepareMs: Math.round(performance.now() - start),
		}),
	);
	counts.share();
	await run("time");
}
