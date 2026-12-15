// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Yuanhao Li
//! Offline experiment. Decode the executable page supplied by the caller
//! in a fresh test machine. No guest instruction executes on this path.
//! Output is for measurement only. A matching PC alone cannot authorize
//! installation in a running machine.
const std = @import("std");
const Machine = @import("a64/machine.zig").Machine;
const Blocks = @import("a64/tier.zig").Blocks;
const jit = @import("a64/jit/emit.zig");

var page: [1024]u32 = undefined;
var output: [128 * 1024]u8 = undefined;
var immediates: [4096]u32 = undefined;
var num_immediates: usize = 0;

pub fn kwemuOfflineImmediate(pos: usize) void {
    if (num_immediates < immediates.len) immediates[num_immediates] = @intCast(pos);
    num_immediates += 1;
}

export fn offsets() [*]u32 {
    return &immediates;
}

export fn count() usize {
    return if (num_immediates <= immediates.len) num_immediates else 0;
}

export fn inputPage() [*]u32 {
    return &page;
}

export fn outputBytes() [*]u8 {
    return &output;
}

export fn translate(pc: u64) usize {
    if (pc & 3 != 0 or pc >= 1 << 48) return 0;
    var m = Machine.init(std.heap.wasm_allocator) catch return 0;
    defer m.deinit();
    m.code(pc & ~@as(u64, 4095), &page);
    const block = m.cpu.lookupIn(Blocks, pc) catch return 0;
    num_immediates = 0;
    var limit: usize = block.n;
    const size = jit.C.emitModule(m.cpu, block, null, &limit) catch return 0;
    if (size > output.len) return 0;
    @memcpy(output[0..size], m.cpu.priv.jit.buf[0..size]);
    return size;
}
