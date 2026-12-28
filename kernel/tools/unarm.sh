#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Yuanhao Li
# Build the matched UnARM pair from two pinned local Git trees.
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
cpu=9778918b710f532ae86d45bea5eb0da45ffb9049
compiler=35efca0490c69a5d6bb43a84eb7cb26c02843b36
check=
if [ "${1:-}" = --test ]; then
	check=--test
	shift
fi
if [ "$#" != 2 ]; then
	echo "usage: $0 [--test] /path/to/unarm NEW_DIRECTORY" >&2
	exit 2
fi
repo="$1"
out="$2"
if [ -e "$out" ] || [ -L "$out" ]; then
	echo "choose a new output directory: $out" >&2
	exit 1
fi
export GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1
if ! git -C "$repo" cat-file -e "$compiler^{commit}" 2>/dev/null; then
	echo "expected a local UnARM checkout with commit $compiler" >&2
	exit 1
fi
sources=(build.zig build.zig.zon src include test)
if ! git -C "$root" cat-file -e "$cpu^{commit}" 2>/dev/null; then
	echo "missing the matched CPU revision $cpu" >&2
	exit 1
fi
if ! git -C "$root" diff --quiet "$cpu" -- "${sources[@]}" ':(exclude)test/kwemu-pair.sh' ||
	[ -n "$(git -C "$root" ls-files -o --exclude-standard -- "${sources[@]}" ':(exclude)test/kwemu-pair.sh')" ]; then
	echo "kwemu sources differ from the matched baseline $cpu" >&2
	exit 1
fi
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/kwemu" "$tmp/unarm"
git -C "$root" archive "$cpu" "${sources[@]}" | tar xf - -C "$tmp/kwemu"
git -C "$repo" archive "$compiler" | tar xf - -C "$tmp/unarm"
if [ -n "${ZIG:-}" ] || [ -x "$root/vendor/toolchain/zig/zig" ]; then
	mkdir "$tmp/bin"
	ln -s "$(realpath "${ZIG:-$root/vendor/toolchain/zig/zig}")" "$tmp/bin/zig"
	export PATH="$tmp/bin:$PATH"
fi
if [ "$(zig version)" != 0.16.0 ]; then
	echo "UnARM needs Zig 0.16.0" >&2
	exit 1
fi
sh "$tmp/unarm/scripts/build-abi9.sh" ${check:+"$check"} "$tmp/kwemu" "$out"
node "$tmp/unarm/compat/abi9/verify.mjs" "$out"
if [ -n "$check" ]; then
	node "$tmp/unarm/compat/abi9/packed.mjs" "$out"
fi
