import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StoreBusy } from "../src/index.js";
import { acquire, acquireAsync, lockInternals, readOwner, release } from "../src/lock.js";
import { procStartInternals, procStart } from "../src/procstart.js";

const HOST = "h1";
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

test("a dead owner's lock is taken over, and so is a live pid whose ps-lstart-utc reading differs", () => {
	const d = dir();
	plant(join(d, "a.lock"), { pid: deadPid, token: "x", host: HOST });
	const t = acquire(join(d, "a.lock"), { waitMs: 0, host: HOST });
	assert.equal(readOwner(join(d, "a.lock"))?.token, t);
	if (process.platform !== "win32") {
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

test("the async acquire takes the lock once it is released", async () => {
	const d = dir(), lock = join(d, "a.lock");
	const t = acquire(lock, { waitMs: 0, host: HOST });
	setTimeout(() => release(lock, t), 150);
	const started = Date.now();
	const t2 = await acquireAsync(lock, { waitMs: 3000, host: HOST });
	assert.ok(Date.now() - started >= 100);
	assert.equal(readOwner(lock)?.token, t2);
	await assert.rejects(acquireAsync(lock, { waitMs: 120, host: HOST }), StoreBusy);
});
