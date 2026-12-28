// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Yuanhao Li
//! Per-CPU cache of the pure ARM64 decoder's result, before following any
//! branch or specializing a block. Callers must still fetch the instruction
//! and perform all address translation, validation and invalidation.
const std = @import("std");
const ops = @import("ops.zig");

pub const slots = 4096;
const valid = 8;
const relative = 16;
const page = 32;
const tag_mask = ~@as(u32, 7 | relative | page);
const Entry = extern struct { lo: u64, imm: u64 };

pub const Word = struct {
    lo: u64,
    imm: u64,
    meta: u32,

    pub inline fn decoded(self: Word) ops.Decoded {
        return .{ .lo = self.lo, .imm = self.imm, .ends = self.meta & 1 != 0 };
    }
};

pub inline fn raw(inst: u32, pc: u64) Word {
    const d = ops.decode(inst, pc);
    var meta: u32 = @intFromBool(d.ends);
    // ABI 9 also needs the SP checks for the original encoding. The
    // standalone ABI 7 frontend has no separate SP classification.
    if (@hasDecl(ops, "spUse")) {
        const sp = ops.spUse(inst);
        meta |= @as(u32, @intFromBool(sp.base)) << 1;
        meta |= @as(u32, @intFromBool(sp.breaks)) << 2;
    }
    return .{ .lo = d.lo, .imm = d.imm, .meta = meta };
}

fn relocation(d: Word, inst: u32) u32 {
    // Match the decoded operation as well as the instruction class. Some
    // forms become NOPs (e.g. PRFM literal), others fall back to generic.
    return switch (d.decoded().h()) {
        .b, .bl, .cbz, .tbz, .bcond, .generic => relative,
        .movi => if (inst & 0x1f00_0000 == 0x1000_0000)
            (if (inst >> 31 == 0) relative else page)
        else
            0,
        .ldr32_i, .ldr64_i, .ldr_q_i, .ldr_v => if (inst & 0x3b00_0000 == 0x1800_0000) relative else 0,
        else => 0,
    };
}

inline fn base(flags: u32, pc: u64) u64 {
    return if (flags & relative != 0) pc else if (flags & page != 0) pc & ~@as(u64, 4095) else 0;
}

pub const Cache = extern struct {
    tags: [slots]u32,
    data: [slots]Entry,
    attempts: u32,
    matches: u32,
    skip: u32,
    delay: u32,

    const window = 512;
    const min_delay = 2048;
    const max_delay = 16384;

    pub fn reset(self: *Cache) void {
        // A freestanding Wasm CPU must not acquire a libc memset import.
        const tags: *volatile [slots]u32 = &self.tags;
        for (0..slots) |i| tags[i] = 0;
        self.attempts = 0;
        self.matches = 0;
        self.skip = 0;
        self.delay = 0;
    }

    pub inline fn enabled(self: *const Cache) bool {
        return self.skip == 0;
    }

    /// Decide once per block. Back off after low-reuse windows, then
    /// periodically sample again. Only the current CPU changes its policy.
    pub inline fn endBlock(self: *Cache, count: u32, hits: u32) void {
        if (self.skip != 0) {
            self.skip -|= count;
            return;
        }
        self.matches += hits;
        self.attempts += count;
        if (self.attempts < window) return;
        // A probe needs more evidence to resume than a working cache needs
        // to stay on. Count words, so short blocks have the right weight.
        const target: u32 = if (self.delay == 0) 42 else 48;
        if (self.matches * 100 < self.attempts * target) {
            self.delay = std.math.clamp(self.delay * 2, min_delay, max_delay);
            self.skip = self.delay;
        } else self.delay = 0;
        self.matches = 0;
        self.attempts = 0;
    }

    fn fill(self: *Cache, i: u32, inst: u32, tag: u32, pc: u64) Word {
        const d = raw(inst, pc);
        const kind = relocation(d, inst);
        self.data[i] = .{ .lo = d.lo, .imm = d.imm -% base(kind, pc) };
        self.tags[i] = tag | kind | d.meta;
        return d;
    }

    pub inline fn lookup(self: *Cache, inst: u32, pc: u64, hits: *u32) Word {
        // Odd multiplication is bijective modulo 2^32. The index supplies
        // the top bits and the tag stores the low 26, so equality is exact.
        const hash = inst *% 0x9e37_79b9;
        const i = hash >> (32 - @ctz(@as(u32, slots)));
        const tag = (hash << 6) | valid;
        const key = self.tags[i];
        if ((key & tag_mask) != tag) return self.fill(i, inst, tag, pc);
        hits.* += 1;
        return .{ .lo = self.data[i].lo, .imm = self.data[i].imm +% base(key, pc), .meta = key & 7 };
    }
};

comptime {
    std.debug.assert(slots >= 64 and std.math.isPowerOfTwo(slots));
    std.debug.assert(@sizeOf(Cache) == slots * 20 + 16);
}
