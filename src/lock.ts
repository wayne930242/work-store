import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { StoreBusy } from "./errors.js";
import { procStart, type ProcStart } from "./procstart.js";

/** A lock's owner file: written into a fresh folder that is renamed into place, so a lock appears whole or not at all (spec §5). */
export interface Owner {
	pid: number;
	token: string;
	host: string;
	start?: { kind: string; value: string };
}
export interface LockOptions {
	/** Retry a held lock until this many ms have passed; 0 tries once. The sync form never sleeps. */
	waitMs: number;
	host: string;
	/** Read another pid's start time to tell a reused pid. Defaults to `waitMs > 0`: the server's look (0) reads none. */
	readStarts?: boolean;
}
type Hook = (path: string) => void;
/** Internal: test hooks at the race points, and the break taker. Not exported from the package. */
export const lockInternals = {
	hooks: { afterRead: undefined as Hook | undefined, beforeMove: undefined as Hook | undefined, beforeBreakMove: undefined as Hook | undefined },
	takeBreak,
};

const RACE = new Set(["EEXIST", "ENOTEMPTY", "EISDIR", "ENOTDIR", "EPERM"]);
const code = (e: unknown) => (e as NodeJS.ErrnoException).code ?? "";

export function readOwner(lock: string): Owner | undefined {
	try {
		const o = JSON.parse(readFileSync(join(lock, "owner"), "utf8")) as Owner;
		return Number.isSafeInteger(o.pid) && o.pid > 0 && typeof o.token === "string" && typeof o.host === "string" ? o : undefined;
	} catch {
		return undefined;
	}
}
/** Makes `path` whole with this call's owner in one rename; false when another folder is there. */
function make(path: string, owner: Owner): boolean {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const made = `${path}.${owner.token}.new`;
	mkdirSync(made, { mode: 0o700 });
	try {
		writeFileSync(join(made, "owner"), JSON.stringify(owner), { mode: 0o600 });
		renameSync(made, path);
		return true;
	} catch (e) {
		rmSync(made, { recursive: true, force: true });
		if (RACE.has(code(e))) return false;
		throw e;
	}
}
/** Removes a folder by moving it aside first, so a concurrent reader never sees half of it. */
function drop(path: string, token: string) {
	const gone = `${path}.${token}.gone`;
	try {
		renameSync(path, gone);
	} catch {
		return;
	}
	rmSync(gone, { recursive: true, force: true });
}
const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return code(e) === "EPERM";
	}
};
/** Dead: on this host, and the pid is gone, or both start readings exist with the same kind and differ. Never by age. */
type Starts = Map<string, ProcStart | undefined>;
function dead(o: Owner, host: string, readStarts: boolean, starts: Starts): boolean {
	if (o.host !== host) return false;
	if (!alive(o.pid)) return true;
	if (!readStarts || !o.start) return false;
	// Read once per owner (pid and token) within one acquire: a contended spin spawns no further `ps`.
	const key = `${o.pid}:${o.token}`;
	if (!starts.has(key)) starts.set(key, procStart(o.pid));
	const now = starts.get(key);
	return !!now && now.kind === o.start.kind && now.value !== o.start.value;
}
function ownerFor(host: string): Owner {
	const start: ProcStart | undefined = procStart(process.pid);
	return { pid: process.pid, token: randomUUID(), host, ...(start ? { start } : {}) };
}

/** Takes `<lock>.break`, itself taken over only from a dead owner and checked after the move: a moved folder that is not the dead owner's goes back. */
function takeBreak(brk: string, o: LockOptions, starts: Starts = new Map()): string | undefined {
	const me = ownerFor(o.host);
	const readStarts = o.readStarts ?? o.waitMs > 0;
	for (;;) {
		if (make(brk, me)) return me.token;
		const held = readOwner(brk);
		if (!held) {
			if (!existsSync(brk)) continue;
			return undefined;
		}
		if (!dead(held, o.host, readStarts, starts)) return undefined;
		lockInternals.hooks.beforeBreakMove?.(brk);
		const gone = `${brk}.${me.token}.gone`;
		try {
			renameSync(brk, gone);
		} catch {
			continue;
		}
		if (readOwner(gone)?.token === held.token) {
			rmSync(gone, { recursive: true, force: true });
			continue;
		}
		try {
			renameSync(gone, brk);
		} catch {
			/* a third taker made a new break meanwhile; the moved one is that taker's to miss */
		}
		return undefined;
	}
}

type Attempt = { got: string } | { retry: true } | { busy: string };
function attempt(lock: string, o: LockOptions, starts: Starts): Attempt {
	const me = ownerFor(o.host);
	if (make(lock, me)) return { got: me.token };
	const held = readOwner(lock);
	lockInternals.hooks.afterRead?.(lock);
	if (!held) return existsSync(lock) ? { busy: "with an unreadable owner" } : { retry: true };
	if (!dead(held, o.host, o.readStarts ?? o.waitMs > 0, starts)) return { busy: `by process ${held.pid} on ${held.host}` };
	const brk = `${lock}.break`;
	const bt = takeBreak(brk, o, starts);
	if (!bt) return { busy: `while process ${held.pid}'s dead lock is being taken over` };
	try {
		const now = readOwner(lock);
		lockInternals.hooks.beforeMove?.(lock);
		if (!now) return existsSync(lock) ? { busy: "with an unreadable owner" } : { retry: true };
		if (now.token !== held.token) return { busy: `by process ${now.pid} on ${now.host}` };
		// A third taker can move this break aside while another makes a new one: hold off unless the break is still ours.
		if (readOwner(brk)?.token !== bt) return { busy: "while another taker holds the break" };
		drop(lock, me.token);
		return { retry: true };
	} finally {
		release(brk, bt);
	}
}

/** Takes the lock and returns its token. Retries with no sleep until `waitMs`, then throws StoreBusy with the lock's path. */
export function acquire(lock: string, o: LockOptions): string {
	const until = Date.now() + o.waitMs;
	const starts: Starts = new Map();
	for (;;) {
		const a = attempt(lock, o, starts);
		if ("got" in a) return a.got;
		if ("retry" in a) continue;
		if (Date.now() >= until) throw new StoreBusy(lock, a.busy);
	}
}
/** The same, sleeping 50 ms between tries. */
export async function acquireAsync(lock: string, o: LockOptions): Promise<string> {
	const until = Date.now() + o.waitMs;
	const opts = { ...o, readStarts: o.readStarts ?? true };
	for (;;) {
		const a = attempt(lock, opts, new Map());
		if ("got" in a) return a.got;
		if ("retry" in a) continue;
		if (Date.now() >= until) throw new StoreBusy(lock, a.busy);
		await new Promise((done) => setTimeout(done, 50));
	}
}
/** Removes the lock only while its owner token is still this call's. */
export function release(lock: string, token: string): void {
	if (readOwner(lock)?.token === token) drop(lock, token);
}
export function withLock<T>(lock: string, o: LockOptions, fn: () => T): T {
	const token = acquire(lock, o);
	try {
		return fn();
	} finally {
		release(lock, token);
	}
}
