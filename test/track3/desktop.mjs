// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Yuanhao Li
// In a disposable checkout of Unomarchy 78c4a19 with its deps and image,
// start serve.mjs on loopback. From that same directory run e.g.
// PORT=29881 node /path/to/unkernel/test/track3/desktop.mjs four
// Optionally pass CHROME_BIN for a native host Chrome or SPARK=1 to
// measure guest V8's eager baseline compiler separately from engine work.
// Reuse the stock search fixture and pixel verification. No files change.
import assert from "node:assert/strict";
// Use variant source with SOURCE_BUNDLE=/path/to/local/unkernel.wasm
// to run a source build directly. Both kernel builds must use the same flags.
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { kernelFor } from "./variants.mjs";

const variant = process.argv[2] || "stock";
const guestTier = process.env.SPARK === "1" ? "sparkplug" : "default";
process.env.HARDWARE_GPU = "1";
process.env.BUNDLE ??= resolve("node_modules/unkernel/dist/unkernel.wasm");
const kernel = await kernelFor(variant);
const bench = pathToFileURL(resolve("tools/bench-frames.mjs")).href;
const launcher = pathToFileURL(resolve("test/browser.mjs")).href;
function replace(text, pattern, next) {
	assert.equal(text.split(pattern).length, 2, "Expected Unomarchy 78c4a19: " + pattern);
	return text.replace(pattern, () => next);
}
registerHooks({
	load(url, context, nextLoad) {
		const result = nextLoad(url, context);
		if (url !== bench && url !== launcher) return result;
		let source = Buffer.from(result.source).toString();
		if (url === launcher) {
			if (process.env.CHROME_BIN)
				source = replace(source, 'channel: "chrome"', "executablePath:process.env.CHROME_BIN,timeout:120000");
		} else {
			source = replace(
				source,
				'const flags = "&mem=2048&cpus=2";',
				`
    const flags="&mem=1536&cpus=4";
    await page.route("**/trial.pack",r=>r.fulfill({body:globalThis.track3Kernel,contentType:"application/wasm"}));
   `,
			);
			source = replace(
				source,
				"const body = text",
				`const body = text.replace("const boot = (disk) => createKernel({",
    "const kernel = new Uint8Array(await (await fetch('/trial.pack')).arrayBuffer()); const boot = (disk) => createKernel({ kernel, profile:false,")`,
			);
			source = replace(
				source,
				'assert(body.includes("bitmapFrames.set")',
				'assert(body.includes("trial.pack") && body.includes("bitmapFrames.set")',
			);
			source = replace(
				source,
				"await page.evaluate(async (html) => {",
				`
    const arch=await page.evaluate(async ()=>(await navigator.userAgentData.getHighEntropyValues(["architecture"])).architecture);
    const launch=await page.evaluate(()=>performance.now());
    await page.evaluate(async (html) => {`,
			);
			if (guestTier === "sparkplug")
				source = replace(source, "setsid -f chromium --app=", "setsid -f chromium --js-flags=--always-sparkplug --app=");
			source = replace(
				source,
				"await page.waitForTimeout(1500);",
				`
    const firstMs=await page.evaluate(()=>performance.now())-launch;
    await page.waitForTimeout(1500);`,
			);
			source = replace(source, "i < 24;", "i < 16;");
			source = replace(
				source,
				"const summary = summarize(data, start, scroll, samples);",
				`
    const jit=await page.evaluate(()=>vm.stats().jit);
    assert(jit.enabled && jit.compiled>0 && !jit.failed && !jit.refused);
    const summary=summarize(data,start,scroll,samples);
    assert(Object.values(summary.scroll.surfaces).some(s=>s.commits>1));
   `,
			);
			source = replace(
				source,
				"{ index, samples, start, scroll, summary, ...data }",
				`{index, variant:${JSON.stringify(variant)},guestTier:${JSON.stringify(guestTier)},arch,firstMs,jit,samples,start,scroll,summary,...data}`,
			);
		}
		return { ...result, source };
	},
});
globalThis.track3Kernel = Buffer.from(kernel);
await import(bench);
