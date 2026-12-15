// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Yuanhao Li
//! Offline experiment. Decode the executable page supplied by the caller
//! in an isolated scratch buffer. No guest instruction executes on this path.
//! Output is for measurement only. A matching PC alone cannot authorize
//! installation in a running machine.
const kwemu = @import("emu/kwemu.zig");
const run = @import("a64/run.zig");
const tier = @import("a64/tier.zig");
const ops = @import("a64/ops.zig");
const Blocks = tier.Blocks;
const jit = @import("a64/jit/emit.zig");

var storage: [kwemu.cpu_size]u8 align(8) = undefined;
var initialized = false;
var page: [1024]u32 align(4096) = undefined;
var output: [128 * 1024]u8 = undefined;
var immediates: [4096]u32 = undefined;
var num_immediates: usize = 0;
// Exact byte offset and original instruction for each op in execution
// order. Guard the whole path, also across folded B and BL targets.
var guard: [2 * tier.max_block]u32 = undefined;
var guard_len: usize = 0;

export fn guardWords() [*]u32 {
    return &guard;
}

export fn guardLength() usize {
    return guard_len;
}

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
    guard_len = 0;
    num_immediates = 0;
    if (pc & 3 != 0 or pc >= 1 << 48) return 0;
    // This offline instance owns exactly one input page and never enters
    // kw_run. Decode each request from the current input, even at a repeated
    // PC. No VM mapping, TLB or decoded block is shared with a live guest.
    const cpu: *kwemu.Cpu = @ptrCast(&storage);
    if (!initialized) {
        run.cpuInit(cpu);
        initialized = true;
    }
    cpu.priv.ops_used = 0;
    var block: kwemu.Block = undefined;
    Blocks.decode(cpu, &block, pc, @intFromPtr(&page) + (pc & 4095));
    var limit: usize = block.n;
    const size = jit.C.emitModule(cpu, &block, null, &limit) catch return 0;
    if (size > output.len) return 0;
    @memcpy(output[0..size], cpu.priv.jit.buf[0..size]);
    const arena = cpu.opArena(ops.Op) + block.op;
    const words: [*]const u32 = @ptrCast(arena + block.n);
    var cur = pc;
    for (arena[0..block.ninsn], 0..) |op, i| {
        guard[2 * i] = @intCast(cur & 4095);
        guard[2 * i + 1] = words[i];
        cur = ops.nextPc(op, cur);
    }
    guard_len = 2 * block.ninsn;
    return size;
}
