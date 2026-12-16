// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Yuanhao Li
// Opt in on a disposable desktop with the interactive kernel and matching SDK.
// const detach = trackInput(window, level => vm.setInteractionHint(level));
// Call detach() before replacing the VM or leaving its desktop.
export function trackInput(target, setLevel, level = 3, idleMs = 1800) {
	if (!Number.isInteger(level) || level < 0 || level > 4 || !(idleMs > 0) || !Number.isFinite(idleMs))
		throw new RangeError("Invalid interaction level or idle timeout");
	let timer, taper;
	function reset() {
		if (timer === undefined) return;
		target.clearTimeout(timer);
		timer = undefined;
		if (taper !== undefined) target.clearTimeout(taper);
		taper = undefined;
		setLevel(0);
	}
	function begin(event) {
		if (!event.isTrusted) return;
		if (timer === undefined) {
			setLevel(level);
			// A burst gets faster promotion for its first 2.2 seconds.
			// Ease off once even if subsequent keydowns keep it alive.
			if (level > 1) taper = target.setTimeout(() => {
				taper = undefined;
				setLevel(level - 1);
			}, 2200);
		} else target.clearTimeout(timer);
		timer = target.setTimeout(reset, idleMs);
	}
	target.addEventListener("keydown", begin, true);
	target.addEventListener("blur", reset);
	return () => {
		target.removeEventListener("keydown", begin, true);
		target.removeEventListener("blur", reset);
		reset();
	};
}
