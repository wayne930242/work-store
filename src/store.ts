import { randomBytes } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { BadRecordError, OwnershipError, StepRefused, StoreBusy, StoreRefused } from "./errors.js";
import { isRefusal, type Refusal } from "./timeblock.js";
import { linkStateFrom } from "./blocks.js";
import { createJsonLocked, ensureDir, hasEntry, putJson, readJsonIfAny } from "./fsutil.js";
import { storeKey as storeKeyOf } from "./location.js";
import { acquire, release, type LockOptions } from "./lock.js";
import { allowed, changedFields } from "./owners.js";
import { ended, isBad, LOG_KEEP, PREFIX, SOURCES, targetProblem, UID, validate, WRITERS, type Bad, type Binding, type Holder, type LinkState, type NewRecord, type StoreInfo, type Tomb, type WorkRecord, type Writer } from "./schema.js";
import { readRecordFile } from "./recordfile.js";
import { sweepStore, TombCache } from "./sweep.js";

export interface StoreOptions {
	/** How long a busy lock is waited for: sync default 0 (no sleep, one try), async default 10 000 ms. */
	waitMs?: number;
	host?: string;
}
export interface Store {
	info(): StoreInfo | undefined;
	init(o: { root: string; prefix?: string; next?: number; remoteKeys?: string[] }): StoreInfo;
	/** Under the store and counter locks. With `realias`, every live and archived record gets a new alias with the new prefix, and keeps the old one in `aliases`. */
	setPrefix(prefix: string, o?: { realias?: boolean }): StoreInfo;
	setRemoteKeys(keys: string[]): StoreInfo;
	setBinding(b: Binding | undefined): StoreInfo;
	/** Sets or (with undefined) removes one namespace of `store.json.ext` (`ext.ttt`, `ext.sb`); other namespaces are kept. */
	setExt(ns: string, value: Record<string, unknown> | undefined): StoreInfo;
	/** Read-modify-write of one ext namespace under the store lock: `fn` gets a copy of the old value and returns the new one, or undefined to remove it. */
	updateExt(ns: string, fn: (old: Record<string, unknown> | undefined) => Record<string, unknown> | undefined): StoreInfo;
	/** A record with `local.reach` is left out unless `reach: true` (0.2.1). */
	list(o?: { archived?: boolean; reach?: boolean }): { records: WorkRecord[]; bad: Bad[] };
	tombs(): ReadonlyMap<string, Tomb>;
	/** `linkStateFrom` over every live record, offered ones included, and the tombs, with the store's binding: link states only, never content (RV-R002). */
	linkStates(): (token: string) => LinkState | undefined;
	/** Like `list`, a record with `local.reach` is not found unless `reach: true`. */
	get(ref: string, o?: { archived?: boolean; reach?: boolean }): WorkRecord | undefined;
	/** `before(uid)` runs under the new record's lock right before publication (sb writes its sidecar there); if it throws, no record is written.
	 * If linking is unsupported or forbidden (EOPNOTSUPP, ENOTSUP, EPERM, ENOSYS), publication uses a checked rename.
	 * This relies on every writer respecting the uid lock. */
	create(writer: Writer, input: NewRecord, o?: CreateOptions): WorkRecord;
	/** Runs `fn` holding the store lock (migrations, init); the store's own calls inside it nest. Writes nothing itself. `fn` must be synchronous (a promise or thenable
	 * result is refused): a migration uses the sync store with an explicit waitMs. The store lock guards store.json and migration only: it does not block other
	 * processes' create or transact. */
	exclusive<T>(fn: () => T, ..._sync: Sync<T>): T;
	transact(uid: string, writer: Writer, fn: (r: WorkRecord) => WorkRecord | undefined): WorkRecord | undefined;
	/** Applies the ops in order under one record lock, checking ownership and the schema of every intermediate record, and writes only the last. A refused step writes nothing. */
	transactSteps(uid: string, writer: Writer, steps: readonly Step[]): WorkRecord | undefined;
	sweep(now: number): { archived: string[]; removed: string[] };
}
/** One op of a `transactSteps` chain: an op from `./rules`, bound to its arguments. */
export type Step = (r: WorkRecord) => WorkRecord | Refusal;
type Promised<T> = { [K in keyof T]: T[K] extends (...a: infer A) => infer R ? (...a: A) => Promise<R> : never };
export type AsyncStore = Omit<Promised<Store>, "exclusive"> & { exclusive<T>(fn: () => T, ..._sync: Sync<T>): Promise<T> };
/** Refuses, at the type level, a callback that returns a promise or any thenable. */
type Sync<T> = T extends { then: unknown } ? [never] : [];
const isThenable = (v: unknown) => (typeof v === "object" || typeof v === "function") && v !== null && typeof (v as { then?: unknown }).then === "function";
export interface CreateOptions {
	before?: (uid: string) => void;
}

interface StoreFile {
	v: 1;
	root: string;
	key: string;
	remoteKeys: string[];
	binding?: Binding;
	ext: Record<string, unknown>;
	[k: string]: unknown;
}
interface Counter {
	prefix: string;
	next: number;
	[k: string]: unknown;
}
/** The least wait of realias's counter lock and second-pass locks, whatever the store's waitMs. */
const REALIAS_WAIT_MS = 2000;
const B32 = "abcdefghijklmnopqrstuvwxyz234567";
export const mintUid = () => `p_${[...randomBytes(10)].map((b) => B32[b % 32]).join("")}`;
const iso = (ms = Date.now()) => new Date(ms).toISOString();
const collides = (prefix: string, keys: readonly string[]) => keys.some((k) => k.toUpperCase() === prefix.toUpperCase());

export class SyncStore implements Store {
	readonly dir: string;
	private readonly lockOpts: LockOptions;
	/** Internal: the cached `tombs.json`, read and written by the sweep under the store lock. */
	readonly tombCache: TombCache;
	/** Busy errors raised by this store's own locks: the async store retries these, never a StoreBusy thrown by a transact callback. */
	readonly ownBusy = new WeakSet<Error>();
	constructor(dir: string, o: { waitMs: number; host: string; readStarts?: boolean }) {
		this.dir = dir;
		this.lockOpts = { waitMs: o.waitMs, host: o.host, ...(o.readStarts !== undefined ? { readStarts: o.readStarts } : {}) };
		this.tombCache = new TombCache(this.tombsFile);
	}
	get recordsDir() {
		return join(this.dir, "records");
	}
	get archiveDir() {
		return join(this.dir, "archive");
	}
	get tombsFile() {
		return join(this.dir, "tombs.json");
	}
	private get storeFile() {
		return join(this.dir, "store.json");
	}
	private get counterFile() {
		return join(this.dir, "counter.json");
	}
	lockPath(name: string) {
		return join(this.dir, "locks", `${name}.lock`);
	}
	/** `fn` under the named lock (a uid, `_store` or `_counter`). */
	withLock<T>(name: string, fn: () => T, o: Partial<LockOptions> = {}): T {
		if (name === "_store") {
			// A nested store.json write inside an updateExt callback would be overwritten by the outer write: refuse it.
			if (this.inExtCallback) throw new StoreRefused("store.json writes are refused inside an updateExt callback");
			// Reentrant only inside exclusive, so a migration can call init, setPrefix and the rest.
			if (this.inExclusive) return fn();
		}
		ensureDir(join(this.dir, "locks"));
		const lock = this.lockPath(name);
		let token: string;
		try {
			token = acquire(lock, { ...this.lockOpts, ...o });
		} catch (e) {
			if (e instanceof StoreBusy) this.ownBusy.add(e);
			throw e;
		}
		try {
			return fn();
		} finally {
			release(lock, token);
		}
	}
	private inExclusive = false;
	private inExtCallback = false;
	exclusive<T>(fn: () => T, ..._sync: Sync<T>): T {
		return this.withLock("_store", () => {
			const outer = this.inExclusive;
			this.inExclusive = true;
			try {
				const out = fn();
				if (isThenable(out)) throw new StoreRefused("exclusive takes a synchronous callback: the store lock would be released at its first await");
				return out;
			} finally {
				this.inExclusive = outer;
			}
		});
	}
	private readStoreFile(): StoreFile | undefined {
		return readJsonIfAny(this.storeFile) as StoreFile | undefined;
	}
	private readCounter(): Counter {
		const c = readJsonIfAny(this.counterFile) as Counter | undefined;
		return c && typeof c.prefix === "string" && Number.isSafeInteger(c.next) ? c : { prefix: "L", next: 1 };
	}
	private infoOf(s: StoreFile, c: Counter): StoreInfo {
		return { v: 1, root: s.root, key: s.key, remoteKeys: [...s.remoteKeys], ...(s.binding ? { binding: s.binding } : {}), ext: s.ext ?? {}, prefix: c.prefix, next: c.next };
	}
	private needStore(): StoreFile {
		const s = this.readStoreFile();
		if (!s) throw new StoreRefused(`${this.storeFile} does not exist: init the store first`);
		return s;
	}

	info(): StoreInfo | undefined {
		const s = this.readStoreFile();
		return s && this.infoOf(s, this.readCounter());
	}
	init(o: { root: string; prefix?: string; next?: number; remoteKeys?: string[] }): StoreInfo {
		if (o.prefix !== undefined && !PREFIX.test(o.prefix)) throw new StoreRefused(`prefix ${o.prefix} is not [A-Z][A-Z0-9]{0,9}`);
		if (o.next !== undefined && (!Number.isSafeInteger(o.next) || o.next < 1)) throw new StoreRefused(`next ${o.next} is not a positive integer`);
		ensureDir(this.dir);
		return this.withLock("_store", () =>
			this.withLock("_counter", () => {
				const had = this.readStoreFile(), hadCounter = readJsonIfAny(this.counterFile) !== undefined;
				const c = this.readCounter();
				const prefix = hadCounter ? c.prefix : (o.prefix ?? c.prefix);
				const next = Math.max(c.next, o.next ?? 1);
				const remoteKeys = o.remoteKeys ?? had?.remoteKeys ?? [];
				if (collides(prefix, remoteKeys)) throw new StoreRefused(`prefix ${prefix} equals a remote key`);
				const s: StoreFile = had ? { ...had, remoteKeys } : { v: 1, root: o.root, key: storeKeyOf(o.root), remoteKeys, ext: {} };
				const counter: Counter = { ...c, prefix, next };
				putJson(this.storeFile, s);
				putJson(this.counterFile, counter);
				for (const d of [this.recordsDir, this.archiveDir]) ensureDir(d);
				return this.infoOf(s, counter);
			}),
		);
	}
	setPrefix(prefix: string, o: { realias?: boolean } = {}): StoreInfo {
		if (!PREFIX.test(prefix)) throw new StoreRefused(`prefix ${prefix} is not [A-Z][A-Z0-9]{0,9}`);
		return this.withLock("_store", () => {
			const s = this.needStore();
			if (collides(prefix, s.remoteKeys)) throw new StoreRefused(`prefix ${prefix} equals a remote key`);
			const num = (a: string) => Number(a.slice(a.lastIndexOf("-") + 1));
			const stale = () => this.list({ archived: true, reach: true }).records.filter((r) => !r.alias.startsWith(`${prefix}-`)).sort((a, b) => num(a.alias) - num(b.alias));
			/** Gives one record a new alias, read again under its lock; the old alias joins `aliases`. Callers hold the record's and the counter's locks. */
			const realias = (uid: string, mint: () => string) => {
				const live = join(this.recordsDir, `${uid}.json`), archived = join(this.archiveDir, `${uid}.json`);
				let file = live, got = readRecordFile(live, uid);
				if (!got) {
					file = archived;
					got = readRecordFile(archived, uid);
				}
				if (!got || "bad" in got || got.rec.alias.startsWith(`${prefix}-`)) return;
				const rec = got.rec;
				rec.aliases = rec.aliases.includes(rec.alias) ? rec.aliases : [...rec.aliases, rec.alias];
				rec.alias = mint();
				rec.updated = iso();
				putJson(file, rec);
			};
			// Pass 1, with realias: every live and archived record's lock is taken in a loop (store, record, then counter: the lock order) and held while
			// the prefix switches. sb's waitMs-0 calls get StoreBusy meanwhile.
			const records = o.realias ? stale() : [];
			const settle = { waitMs: Math.max(this.lockOpts.waitMs, REALIAS_WAIT_MS) };
			ensureDir(join(this.dir, "locks"));
			const held: [string, string][] = [];
			let info: StoreInfo;
			try {
				for (const r of records) {
					const lock = this.lockPath(r.uid);
					try {
						held.push([lock, acquire(lock, this.lockOpts)]);
					} catch (e) {
						if (e instanceof StoreBusy) this.ownBusy.add(e);
						throw e;
					}
				}
				info = this.withLock("_counter", () => {
					const c = this.readCounter();
					let next = c.next;
					for (const r of records) realias(r.uid, () => `${prefix}-${next++}`);
					const counter = { ...c, prefix, next };
					putJson(this.counterFile, counter);
					return this.infoOf(s, counter);
				}, settle);
			} finally {
				for (const [lock, token] of held.reverse()) release(lock, token);
			}
			if (!o.realias) return info;
			// Pass 2: a create that read the counter before the switch may have linked a record with the old prefix after pass 1 listed the records.
			// The counter now mints only the new prefix, so one more pass, each record under its own lock, leaves none behind. A create that minted before
			// the switch still holds its record's lock until it links, so the uids of held record locks are waited for and checked too.
			// Its locks wait at least REALIAS_WAIT_MS even at waitMs 0: an in-flight create holds them for milliseconds, and a StoreBusy here would leave
			// records on the old prefix after the switch (running the realias again fixes that).
			const inFlight = readdirSync(join(this.dir, "locks")).flatMap((n) => (/^p_[a-z2-7]{10}\.lock$/.test(n) ? [n.slice(0, -5)] : []));
			for (const r of [...stale(), ...inFlight.map((uid) => ({ uid }))])
				this.withLock(r.uid, () =>
					this.withLock("_counter", () => {
						const c = this.readCounter();
						realias(r.uid, () => `${prefix}-${c.next++}`);
						putJson(this.counterFile, c);
					}, settle),
					settle,
				);
			return { ...info, next: this.readCounter().next };
		});
	}
	setRemoteKeys(keys: string[]): StoreInfo {
		if (!keys.every((k) => typeof k === "string" && k)) throw new StoreRefused("remote keys must be non-empty strings");
		return this.withLock("_store", () => {
			const s = this.needStore(), c = this.readCounter();
			if (collides(c.prefix, keys)) throw new StoreRefused(`prefix ${c.prefix} equals a remote key`);
			const next = { ...s, remoteKeys: [...keys] };
			putJson(this.storeFile, next);
			return this.infoOf(next, c);
		});
	}
	setBinding(b: Binding | undefined): StoreInfo {
		if (b && (!SOURCES.includes(b.source) || !Array.isArray(b.targets) || !b.targets.length || !b.targets.every((t) => typeof t === "string" && t)))
			throw new StoreRefused("a binding needs a known source and at least one target");
		const tp = b && b.targets.map((t) => targetProblem(b.source, t)).find(Boolean);
		if (tp) throw new StoreRefused(`a binding target: ${tp}`);
		return this.withLock("_store", () => {
			const { binding: _old, ...s } = this.needStore();
			const next: StoreFile = b ? { ...s, binding: { source: b.source, targets: [...b.targets] } } : s;
			putJson(this.storeFile, next);
			return this.infoOf(next, this.readCounter());
		});
	}
	setExt(ns: string, value: Record<string, unknown> | undefined): StoreInfo {
		if (!/^[a-z][a-z0-9-]{0,31}$/.test(ns)) throw new StoreRefused(`ext namespace ${ns} is not [a-z][a-z0-9-]{0,31}`);
		if (value !== undefined && (typeof value !== "object" || value === null || Array.isArray(value))) throw new StoreRefused("an ext value is an object");
		const copy = value === undefined ? undefined : (structuredClone(value) as Record<string, unknown>);
		return this.withLock("_store", () => {
			const s = this.needStore();
			const { [ns]: _old, ...rest } = s.ext ?? {};
			const next: StoreFile = { ...s, ext: copy === undefined ? rest : { ...rest, [ns]: copy } };
			putJson(this.storeFile, next);
			return this.infoOf(next, this.readCounter());
		});
	}

	updateExt(ns: string, fn: (old: Record<string, unknown> | undefined) => Record<string, unknown> | undefined): StoreInfo {
		if (!/^[a-z][a-z0-9-]{0,31}$/.test(ns)) throw new StoreRefused(`ext namespace ${ns} is not [a-z][a-z0-9-]{0,31}`);
		return this.withLock("_store", () => {
			const s = this.needStore();
			const { [ns]: old, ...rest } = s.ext ?? {};
			this.inExtCallback = true;
			let value: Record<string, unknown> | undefined;
			try {
				value = fn(old === undefined ? undefined : (structuredClone(old) as Record<string, unknown>));
			} finally {
				this.inExtCallback = false;
			}
			if (value !== undefined && (typeof value !== "object" || value === null || Array.isArray(value))) throw new StoreRefused("an ext value is an object");
			const next: StoreFile = { ...s, ext: value === undefined ? rest : { ...rest, [ns]: structuredClone(value) } };
			putJson(this.storeFile, next);
			return this.infoOf(next, this.readCounter());
		});
	}

	private listDir(dir: string, records: WorkRecord[], bad: Bad[]) {
		let names: string[];
		try {
			names = readdirSync(dir);
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
			throw e;
		}
		for (const name of names.sort()) {
			if (!name.endsWith(".json")) continue;
			const file = join(dir, name);
			const r = readRecordFile(file, name.slice(0, -5));
			if (!r) continue;
			if ("bad" in r) bad.push({ file, reason: r.bad });
			else records.push(r.rec);
		}
	}
	list(o: { archived?: boolean; reach?: boolean } = {}): { records: WorkRecord[]; bad: Bad[] } {
		let records: WorkRecord[] = [];
		const bad: Bad[] = [];
		this.listDir(this.recordsDir, records, bad);
		if (o.archived) this.listDir(this.archiveDir, records, bad);
		// A1 「維持現在的範圍」: offered work stays off the board unless the caller (sb's pool) asks for it.
		if (!o.reach) records = records.filter((r) => r.local.reach === undefined);
		this.tombCache.get();
		if (this.tombCache.problem) bad.push({ file: this.tombsFile, reason: this.tombCache.problem });
		return { records, bad };
	}
	tombs(): ReadonlyMap<string, Tomb> {
		return this.tombCache.get();
	}
	linkStates(): (token: string) => LinkState | undefined {
		return linkStateFrom(this.list({ reach: true }).records, this.tombs(), this.info()?.binding);
	}
	get(ref: string, o: { archived?: boolean; reach?: boolean } = {}): WorkRecord | undefined {
		const r = ref.startsWith("local:") ? ref.slice(6) : ref.startsWith("item:") ? ref.slice(5) : ref;
		if (UID.test(r)) {
			for (const dir of o.archived ? [this.recordsDir, this.archiveDir] : [this.recordsDir]) {
				const got = readRecordFile(join(dir, `${r}.json`), r);
				if (got && "rec" in got) return got.rec.local.reach === undefined || o.reach ? got.rec : undefined;
			}
			return undefined;
		}
		const { records } = this.list(o);
		return records.find((x) => x.alias === r) ?? records.find((x) => x.aliases.includes(r));
	}
	create(writer: Writer, input: NewRecord, o: CreateOptions = {}): WorkRecord {
		if (!WRITERS.includes(writer)) throw new StoreRefused(`unknown writer ${String(writer)}`);
		if (input.local?.reach !== undefined && writer !== "pool") throw new StoreRefused("only pool creates a record with local.reach");
		const uid = input.uid ?? mintUid();
		if (!UID.test(uid)) throw new StoreRefused(`uid ${uid} is not p_ and 10 base32`);
		const now = iso();
		const { uid: _u, aliases, created, updated, local, ...rest } = input;
		const draft: WorkRecord = {
			...rest,
			v: 1,
			uid,
			alias: "L-1",
			aliases: aliases ? [...aliases] : [],
			created: created ?? now,
			updated: updated ?? now,
			local: { ...local, log: trimLog(local.log ?? [{ at: now, what: "created", by: writer }]) },
		};
		const check = validate(draft);
		if (isBad(check)) throw new StoreRefused(`record refused: ${check.bad}`);
		const file = join(this.recordsDir, `${uid}.json`), archived = join(this.archiveDir, `${uid}.json`);
		const checkVacant = () => {
			if (hasEntry(file) || hasEntry(archived)) throw new StoreRefused(`uid ${uid} exists`);
		};
		checkVacant();
		ensureDir(this.recordsDir);
		// Record, then counter (the lock order). A sweep may have archived the uid while we waited.
		return this.withLock(uid, () => {
			checkVacant();
			draft.alias = this.withLock("_counter", () => {
				const c = this.readCounter();
				putJson(this.counterFile, { ...c, next: c.next + 1 });
				return `${c.prefix}-${c.next}`;
			});
			o.before?.(uid);
			if (hasEntry(archived) || !createJsonLocked(file, draft)) throw new StoreRefused(`uid ${uid} exists`);
			return draft;
		});
	}
	transact(uid: string, writer: Writer, fn: (r: WorkRecord) => WorkRecord | undefined): WorkRecord | undefined {
		return this.commit(uid, writer, (before) => {
			const after = fn(structuredClone(before));
			if (after !== undefined) checkWrite(writer, before, after);
			return after;
		});
	}
	transactSteps(uid: string, writer: Writer, steps: readonly Step[]): WorkRecord | undefined {
		return this.commit(uid, writer, (before) => {
			let cur = before;
			steps.forEach((run, i) => {
				const next = run(structuredClone(cur));
				if (isRefusal(next)) throw new StepRefused(i + 1, next);
				// A B2 drop or a release of another side's holder must be its own write, so sb's look sees `dropped` (or the return) and tells the holder.
				const h = cur.local.holder;
				if (i < steps.length - 1 && h && !next.local.holder && !holderSide(writer, h))
					throw new StepRefused(i + 1, { code: "holder", reason: `${writer} ends a ${h.kind} holder's claim: write that step alone` });
				checkWrite(writer, cur, next, `step ${i + 1}`);
				cur = next;
			});
			return cur === before ? undefined : cur;
		});
	}
	/** Reads the record under its lock, lets `run` compute the checked next record, and writes it once. */
	private commit(uid: string, writer: Writer, run: (before: WorkRecord) => WorkRecord | undefined): WorkRecord | undefined {
		if (!WRITERS.includes(writer)) throw new StoreRefused(`unknown writer ${String(writer)}`);
		if (!UID.test(uid)) throw new StoreRefused(`uid ${uid} is not p_ and 10 base32`);
		let reopened = false;
		const out = this.withLock(uid, () => {
			const live = join(this.recordsDir, `${uid}.json`), archived = join(this.archiveDir, `${uid}.json`);
			let file = live, got = readRecordFile(live, uid);
			if (!got) {
				file = archived;
				got = readRecordFile(archived, uid);
			}
			if (!got) return undefined;
			if ("bad" in got) throw new BadRecordError(file, got.bad);
			const before = got.rec;
			// RV-R003: to ttt and sync a reach record is absent; the callback never sees it and nothing is written.
			if (before.local.reach !== undefined && (writer === "ttt" || writer === "sync")) return undefined;
			const after = run(before);
			if (after === undefined) return undefined;
			after.updated = iso();
			if (after.local?.log) after.local.log = trimLog(after.local.log);
			// An archived record that stays ended stays archived; one reopened moves back to records/.
			const stays = file === archived && ended(after.local.state);
			putJson(stays ? archived : live, after);
			if (file === archived && !stays) rmSync(archived, { force: true });
			reopened = ended(before.local.state) && !ended(after.local.state);
			return after;
		});
		if (reopened) this.dropTomb(uid);
		return out;
	}
	/** A reopened record's tomb goes, so its waiters count it open again. Taken after the record's lock (store before record); a live record outranks its tomb meanwhile. */
	private dropTomb(uid: string) {
		try {
			this.withLock("_store", () => this.tombCache.remove(uid));
		} catch (e) {
			if (!(e instanceof StoreBusy)) throw e;
		}
	}
	sweep(now: number): { archived: string[]; removed: string[] } {
		return sweepStore(this, now);
	}
}
const holderSide = (w: Writer, h: Holder) => (h.kind === "user" ? w === "ttt" : h.kind === "device" ? w === "pool" : w === "pool" || w === "mirror");
/** Ownership, then the schema, of one write from `before` to `after`. */
function checkWrite(writer: Writer, before: WorkRecord, after: WorkRecord, where?: string) {
	const may = allowed(writer, before, after);
	const refused = changedFields(before, after).filter((f) => !may.has(f));
	if (refused.length) throw new OwnershipError(writer, refused, where);
	const check = validate(after);
	if (isBad(check)) throw new StoreRefused(`${where ? `${where}: ` : ""}record refused: ${check.bad}`);
}
const trimLog = <T>(log: T[]) => (log.length > LOG_KEEP ? log.slice(log.length - LOG_KEEP) : log);

export function openStore(dir: string, o: StoreOptions = {}): Store {
	return new SyncStore(dir, { waitMs: o.waitMs ?? 0, host: o.host ?? os.hostname() });
}
/** The same calls, as Promises; a busy lock is waited for with 50 ms timers up to `waitMs` (default 10 000). */
export function openStoreAsync(dir: string, o: StoreOptions = {}): AsyncStore {
	const inner = new SyncStore(dir, { waitMs: 0, host: o.host ?? os.hostname(), readStarts: true });
	const waitMs = o.waitMs ?? 10_000;
	const run = async <R>(call: () => R): Promise<R> => {
		const until = Date.now() + waitMs;
		for (;;) {
			try {
				return call();
			} catch (e) {
				if (!(e instanceof StoreBusy) || !inner.ownBusy.has(e) || Date.now() >= until) throw e;
				await new Promise((done) => setTimeout(done, 50));
			}
		}
	};
	return {
		info: () => run(() => inner.info()),
		init: (x) => run(() => inner.init(x)),
		setPrefix: (p, x) => run(() => inner.setPrefix(p, x)),
		setRemoteKeys: (k) => run(() => inner.setRemoteKeys(k)),
		setBinding: (b) => run(() => inner.setBinding(b)),
		updateExt: (n, f) => run(() => inner.updateExt(n, f)),
		setExt: (ns, v) => run(() => inner.setExt(ns, v)),
		list: (x) => run(() => inner.list(x)),
		tombs: () => run(() => inner.tombs()),
		linkStates: () => run(() => inner.linkStates()),
		get: (r, x) => run(() => inner.get(r, x)),
		create: (w, i, c) => run(() => inner.create(w, i, c)),
		exclusive: <T>(fn: () => T, ..._sync: Sync<T>) => run(() => (inner.exclusive as (f: () => unknown) => unknown)(fn) as T),
		transact: (u, w, f) => run(() => inner.transact(u, w, f)),
		transactSteps: (u, w, st) => run(() => inner.transactSteps(u, w, st)),
		sweep: (n) => run(() => inner.sweep(n)),
	};
}
