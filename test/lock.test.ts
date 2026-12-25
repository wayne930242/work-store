import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { StoreBusy } from "../src/index.js";
import { acquire, lockInternals, readOwner, release } from "../src/lock.js";
import { procStartInternals, procStart } from "../src/procstart.js";

const HOST = "h1";
const LINUX = process.platform === "linux";
const dir = () => mkdtempSync(join(tmpdir(), "ws-lock-"));
const deadPid = (() => {
	const r = spawnSync(process.execPath, ["-e", "0"]);
	return r.pid as number;
})();
/** A lock folder written by hand, as another process would have left it. */
function plant(lock: string, owner: Record<string, unknown>, age = 0) {
	mkdirSync(lock, { recursive: true });
	writeFileSync(join(lock, "owner"), JSON.stringify(owner));
	if (age) utimesSync(join(lock, "owner"), new Date(Date.now() - age), new Date(Date.now() - age));
}
const ownStart = () => procStart(process.pid);

beforeEach(() => {
	lockInternals.hooks.afterRead = undefined;
	lockInternals.hooks.beforeMove = undefined;
	lockInternals.hooks.beforeBreakMove = undefined;
});

test("a held lock gives StoreBusy at waitMs 0 after one attempt", () => {
	const lock = join(dir(), "a.lock");
	const t = acquire(lock, { waitMs: 0, host: HOST });
	let reads = 0;
	lockInternals.hooks.afterRead = () => void reads++;
	assert.throws(() => acquire(lock, { waitMs: 0, host: HOST }), StoreBusy);
	assert.equal(reads, 1);
	release(lock, t);
	assert.equal(existsSync(lock), false);
});

test("a dead owner's lock is taken over, and so is, off Linux, a live pid whose ps-lstart-utc reading differs", () => {
	const d = dir();
	plant(join(d, "a.lock"), { pid: deadPid, token: "x", host: HOST });
	const t = acquire(join(d, "a.lock"), { waitMs: 0, host: HOST });
	assert.equal(readOwner(join(d, "a.lock"))?.token, t);
	if (process.platform !== "win32" && !LINUX) {
		assert.ok(ownStart(), "own start is readable");
		plant(join(d, "b.lock"), { pid: process.pid, token: "y", host: HOST, start: { kind: "ps-lstart-utc", value: "Mon Jan  1 00:00:00 2001" } });
		const t2 = acquire(join(d, "b.lock"), { waitMs: 100, host: HOST });
		assert.equal(readOwner(join(d, "b.lock"))?.token, t2);
	}
});

test("an owner with a different start kind, or none, is never taken over while its pid lives", () => {
	const d = dir();
	plant(join(d, "a.lock"), { pid: process.pid, token: "x", host: HOST, start: { kind: "win-cim", value: "1" } });
	plant(join(d, "b.lock"), { pid: process.pid, token: "y", host: HOST });
	assert.throws(() => acquire(join(d, "a.lock"), { waitMs: 30, host: HOST }), StoreBusy);
	assert.throws(() => acquire(join(d, "b.lock"), { waitMs: 30, host: HOST }), StoreBusy);
	assert.equal(readOwner(join(d, "a.lock"))?.token, "x");
	assert.equal(readOwner(join(d, "b.lock"))?.token, "y");
});

test("a live owner's lock is never taken over, even an hour old; another host's lock never", () => {
	const d = dir();
	plant(join(d, "a.lock"), { pid: process.pid, token: "x", host: HOST, ...(ownStart() ? { start: ownStart() } : {}) }, 3600_000);
	assert.throws(() => acquire(join(d, "a.lock"), { waitMs: 30, host: HOST }), StoreBusy);
	plant(join(d, "b.lock"), { pid: deadPid, token: "y", host: "elsewhere" });
	assert.throws(() => acquire(join(d, "b.lock"), { waitMs: 30, host: HOST }), (e: unknown) => e instanceof StoreBusy && e.message.includes(join(d, "b.lock")));
	plant(join(d, "c.lock"), {});
	assert.throws(() => acquire(join(d, "c.lock"), { waitMs: 0, host: HOST }), StoreBusy);
});

test("a second taker that read the same dead owner does not move the first taker's new lock", () => {
	const d = dir(), lock = join(d, "a.lock");
	// The second taker runs while the first holds the break, between its owner read and its rename.
	plant(lock, { pid: deadPid, token: "x", host: HOST });
	let inner: unknown;
	lockInternals.hooks.beforeMove = () => {
		lockInternals.hooks.beforeMove = undefined;
		try {
			acquire(lock, { waitMs: 0, host: HOST });
		} catch (e) {
			inner = e;
		}
	};
	const first = acquire(lock, { waitMs: 0, host: HOST });
	assert.ok(inner instanceof StoreBusy);
	assert.equal(readOwner(lock)?.token, first);
	release(lock, first);
	// The second taker read the dead owner, then the first took over completely before it went on.
	plant(lock, { pid: deadPid, token: "x2", host: HOST });
	let firstToken: string | undefined;
	lockInternals.hooks.afterRead = () => {
		lockInternals.hooks.afterRead = undefined;
		firstToken = acquire(lock, { waitMs: 0, host: HOST });
	};
	assert.throws(() => acquire(lock, { waitMs: 0, host: HOST }), StoreBusy);
	assert.ok(firstToken);
	assert.equal(readOwner(lock)?.token, firstToken);
});

test("two takers of a dead break folder: the moved folder's token is checked and put back", () => {
	const d = dir(), lock = join(d, "a.lock"), brk = `${lock}.break`;
	plant(lock, { pid: deadPid, token: "x", host: HOST });
	plant(brk, { pid: deadPid, token: "dead-break", host: HOST });
	let firstBreak: string | undefined;
	lockInternals.hooks.beforeBreakMove = () => {
		lockInternals.hooks.beforeBreakMove = undefined;
		firstBreak = lockInternals.takeBreak(brk, { waitMs: 0, host: HOST });
	};
	assert.throws(() => acquire(lock, { waitMs: 0, host: HOST }), StoreBusy);
	assert.ok(firstBreak);
	assert.equal(readOwner(brk)?.token, firstBreak);
	assert.equal(readOwner(lock)?.token, "x");
	release(brk, firstBreak);
	const t = acquire(lock, { waitMs: 0, host: HOST });
	assert.equal(readOwner(lock)?.token, t);
});

test("at waitMs 0 a lock held by a live pid is busy with no start-time reading of that pid", () => {
	const d = dir();
	ownStart();
	plant(join(d, "a.lock"), { pid: process.pid, token: "x", host: HOST, start: { kind: "ps-lstart-utc", value: "Mon Jan  1 00:00:00 2001" } });
	const before = procStartInternals.reads;
	assert.throws(() => acquire(join(d, "a.lock"), { waitMs: 0, host: HOST }), StoreBusy);
	assert.equal(procStartInternals.reads, before);
});

test("release keeps a lock whose token changed", () => {
	const d = dir(), lock = join(d, "a.lock");
	const t = acquire(lock, { waitMs: 0, host: HOST });
	writeFileSync(join(lock, "owner"), JSON.stringify({ pid: process.pid, token: "someone-else", host: HOST }));
	release(lock, t);
	assert.equal(existsSync(lock), true);
	assert.equal(JSON.parse(readFileSync(join(lock, "owner"), "utf8")).token, "someone-else");
});

test("the own start is read once per process", () => {
	procStartInternals.resetOwn();
	const before = procStartInternals.reads;
	const d = dir();
	for (const n of ["a", "b", "c"]) release(join(d, `${n}.lock`), acquire(join(d, `${n}.lock`), { waitMs: 0, host: HOST }));
	assert.equal(procStartInternals.reads - before, process.platform === "win32" ? 0 : 1);
});

test("a contended acquire reads another owner's start once, not on every retry (RV-F003)", () => {
	if (process.platform === "win32") return;
	const d = dir(), lock = join(d, "a.lock");
	const start = procStart(process.ppid);
	plant(lock, { pid: process.ppid, token: "t", host: HOST, ...(start ? { start } : {}) });
	const before = procStartInternals.reads;
	assert.throws(() => acquire(lock, { waitMs: 150, host: HOST }), StoreBusy);
	assert.equal(procStartInternals.reads - before, 1);
});

test("a taker whose break was replaced does not drop the lock (RV-F007)", () => {
	const d = dir(), lock = join(d, "a.lock"), brk = `${lock}.break`;
	plant(lock, { pid: deadPid, token: "x", host: HOST });
	lockInternals.hooks.beforeMove = () => {
		lockInternals.hooks.beforeMove = undefined;
		writeFileSync(join(brk, "owner"), JSON.stringify({ pid: process.pid, token: "another-taker", host: HOST }));
	};
	assert.throws(() => acquire(lock, { waitMs: 0, host: HOST }), StoreBusy);
	assert.equal(readOwner(lock)?.token, "x");
});

// Linux: `ps` works out lstart from the boot time, which moves when the wall clock is corrected. The lock compares the boot id and start tick instead.
const linux = { skip: LINUX ? false : "Linux only" };
const TICK = "linux-boot-tick";
const OLD_TEXT = { kind: "ps-lstart-utc", value: "Mon Jan  1 00:00:00 2001" };
const bootId = () => readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
/** The start tick of a process whose name holds no space. */
const tickOf = (pid: number) => Number(readFileSync(`/proc/${pid}/stat`, "utf8").split(" ")[21]);
/** Runs `fn` with a `ps` on PATH that prints `text`: what the real one does after a clock step. */
function withPs<T>(text: string, fn: () => T): T {
	const bin = dir(), path = process.env.PATH;
	writeFileSync(join(bin, "ps"), `#!/bin/sh\necho '${text}'\n`);
	chmodSync(join(bin, "ps"), 0o755);
	process.env.PATH = `${bin}${delimiter}${path}`;
	try {
		return fn();
	} finally {
		process.env.PATH = path;
	}
}
/** Runs `fn` while another live process holds the lock `lock`, and the break `brk` when given. */
async function whileHeld(paths: { lock?: string; brk?: string }, fn: (tokens: { lock?: string; brk?: string }) => void) {
	const code = `
		const { acquire, lockInternals } = await import(${JSON.stringify(new URL("../src/lock.js", import.meta.url).href)});
		const { lock, brk } = JSON.parse(process.argv[1]), o = { waitMs: 0, host: ${JSON.stringify(HOST)} };
		console.log(JSON.stringify({ lock: lock && acquire(lock, o), brk: brk && lockInternals.takeBreak(brk, o) }));
		process.stdin.resume();`;
	const child = spawn(process.execPath, ["--input-type=module", "-e", code, JSON.stringify(paths)], { stdio: ["pipe", "pipe", "inherit"] });
	const closed = new Promise((done) => child.once("close", done));
	try {
		const line = await new Promise<string>((done, fail) => {
			child.stdout.once("data", (b) => done(String(b)));
			child.once("close", () => fail(new Error("the holder ended early")));
		});
		fn(JSON.parse(line));
	} finally {
		child.stdin.end();
		await closed;
	}
}

test("a clock step does not make a live holder's lock look dead", linux, async () => {
	const lock = join(dir(), "a.lock");
	await whileHeld({ lock }, (held) => {
		withPs("Mon Jan  1 00:00:02 2001", () => assert.throws(() => acquire(lock, { waitMs: 100, host: HOST }), StoreBusy));
		assert.equal(readOwner(lock)?.token, held.lock);
	});
});

test("a clock step does not make a live taker's break look dead", linux, async () => {
	const lock = join(dir(), "a.lock"), brk = `${lock}.break`;
	plant(lock, { pid: deadPid, token: "x", host: HOST });
	await whileHeld({ brk }, (held) => {
		withPs("Mon Jan  1 00:00:02 2001", () => assert.throws(() => acquire(lock, { waitMs: 100, host: HOST }), StoreBusy));
		assert.equal(readOwner(brk)?.token, held.brk);
		assert.equal(readOwner(lock)?.token, "x");
	});
});

test("a pid reused in this boot or after a reboot loses the lock and the break", linux, () => {
	const pid = process.ppid, d = dir();
	const reused = { boot: `${bootId()}:${tickOf(pid) - 1}`, reboot: `00000000-0000-4000-8000-000000000000:${tickOf(pid)}` };
	for (const [name, value] of Object.entries(reused)) {
		const lock = join(d, `${name}.lock`), owner = { pid, token: "x", host: HOST, start: { kind: TICK, value } };
		plant(lock, owner);
		plant(`${lock}.break`, owner);
		const t = acquire(lock, { waitMs: 100, host: HOST });
		assert.equal(readOwner(lock)?.token, t);
		assert.equal(existsSync(`${lock}.break`), false);
	}
});

test("at waitMs 0 a boot-and-tick record of a live pid is busy with no reading of that pid", linux, () => {
	const lock = join(dir(), "a.lock");
	release(lock, acquire(lock, { waitMs: 0, host: HOST }));
	plant(lock, { pid: process.ppid, token: "x", host: HOST, start: { kind: TICK, value: `${bootId()}:1` } });
	const before = procStartInternals.reads;
	assert.throws(() => acquire(lock, { waitMs: 0, host: HOST }), StoreBusy);
	assert.equal(procStartInternals.reads, before);
});

test("the owner file holds the boot id and start tick, also under a program name with spaces and parentheses", linux, () => {
	const d = dir(), title = process.title;
	const written = (name: string) => {
		procStartInternals.resetOwn();
		acquire(join(d, name), { waitMs: 0, host: HOST });
		return readOwner(join(d, name))?.start;
	};
	try {
		process.title = "plain";
		const want = { kind: TICK, value: `${bootId()}:${tickOf(process.pid)}` };
		assert.deepEqual(written("a.lock"), want);
		process.title = "a) S 1 (b c";
		assert.equal(readFileSync("/proc/self/comm", "utf8").trim(), "a) S 1 (b c");
		assert.deepEqual(written("b.lock"), want);
	} finally {
		process.title = title;
		procStartInternals.resetOwn();
	}
});

test("an unreadable /proc never makes a live holder dead, and writes no start", linux, () => {
	const real = procStartInternals.readProc, d = dir();
	const owner = { pid: process.ppid, token: "x", host: HOST, start: { kind: TICK, value: "another-boot:1" } };
	const fakes: Record<string, (path: string) => string> = {
		"no-proc": () => {
			throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
		},
		"no-boot-id": (path) => (path.endsWith("boot_id") ? "\n" : real(path)),
		"bad-stat": (path) => (path.endsWith("stat") ? "1 (x) S" : real(path)),
	};
	try {
		for (const [name, fake] of Object.entries(fakes)) {
			procStartInternals.resetOwn();
			procStartInternals.readProc = fake;
			const free = join(d, `${name}-free.lock`), held = join(d, `${name}-held.lock`);
			acquire(free, { waitMs: 0, host: HOST });
			assert.equal(readOwner(free)?.start, undefined, name);
			plant(held, owner);
			assert.throws(() => acquire(held, { waitMs: 30, host: HOST }), StoreBusy, name);
			assert.equal(readOwner(held)?.token, "x", name);
		}
	} finally {
		procStartInternals.readProc = real;
		procStartInternals.resetOwn();
	}
});

test("one failed reading of this process's own start is not kept: the next lock records it", linux, () => {
	const real = procStartInternals.readProc, d = dir(), first = join(d, "a.lock"), next = join(d, "b.lock");
	procStartInternals.resetOwn();
	procStartInternals.readProc = () => {
		throw Object.assign(new Error("EMFILE"), { code: "EMFILE" });
	};
	try {
		acquire(first, { waitMs: 0, host: HOST });
		procStartInternals.readProc = real;
		acquire(next, { waitMs: 0, host: HOST });
		assert.equal(readOwner(first)?.start, undefined);
		assert.deepEqual(readOwner(next)?.start, { kind: TICK, value: `${bootId()}:${tickOf(process.pid)}` });
	} finally {
		procStartInternals.readProc = real;
		procStartInternals.resetOwn();
	}
});

test("a 0.2.x record's differing text never takes a live pid's lock or break; a gone pid still loses it", linux, () => {
	const d = dir(), a = join(d, "a.lock"), b = join(d, "b.lock"), c = join(d, "c.lock");
	const live = { pid: process.ppid, host: HOST, start: OLD_TEXT }, gone = { pid: deadPid, host: HOST, start: OLD_TEXT };
	plant(a, { ...live, token: "x" });
	assert.throws(() => acquire(a, { waitMs: 30, host: HOST }), StoreBusy);
	assert.equal(readOwner(a)?.token, "x");
	plant(b, { ...gone, token: "y" });
	plant(`${b}.break`, { ...live, token: "z" });
	assert.throws(() => acquire(b, { waitMs: 30, host: HOST }), StoreBusy);
	assert.equal(readOwner(`${b}.break`)?.token, "z");
	plant(c, { ...gone, token: "y" });
	plant(`${c}.break`, { ...gone, token: "z" });
	const t = acquire(c, { waitMs: 0, host: HOST });
	assert.equal(readOwner(c)?.token, t);
});
