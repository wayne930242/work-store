import { rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { StoreBusy } from "./errors.js";
import { putJson, readJsonIfAny } from "./fsutil.js";
import type { Tomb, WorkRecord } from "./schema.js";
import { readRecordFile } from "./recordfile.js";
import type { SyncStore } from "./store.js";

/** `tombs.json`, read once and kept until its mtime (or inode, or size) changes, so a minute look costs one `stat`. */
export class TombCache {
	private seen: string | undefined;
	private map: ReadonlyMap<string, Tomb> = new Map();
	/** Why `tombs.json` could not be read; while set, nothing writes it (an empty map written over it would lose every tomb). */
	problem: string | undefined;
	constructor(private readonly file: string) {}
	private stamp(): string | undefined {
		try {
			const s = statSync(this.file);
			return `${Math.trunc(s.mtimeMs)}:${s.ino}:${s.size}`;
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw e;
		}
	}
	get(): ReadonlyMap<string, Tomb> {
		const stamp = this.stamp();
		if (stamp === undefined) {
			this.seen = undefined;
			this.problem = undefined;
			this.map = new Map();
			return this.map;
		}
		if (stamp !== this.seen) {
			this.seen = stamp;
			let raw: unknown;
			try {
				raw = readJsonIfAny(this.file);
			} catch (e) {
				if (!(e instanceof SyntaxError)) throw e;
				raw = null;
			}
			const ok = typeof raw === "object" && raw !== null && !Array.isArray(raw) && Object.values(raw).every((t) => typeof t === "object" && t !== null && typeof (t as Tomb).state === "string" && typeof (t as Tomb).swept === "string");
			this.problem = ok ? undefined : "tombs.json is not a map of tombs";
			this.map = new Map(ok ? Object.entries(raw as Record<string, Tomb>) : []);
		}
		return this.map;
	}
	/** Writes the whole map; callers hold the store lock. */
	write(map: ReadonlyMap<string, Tomb>) {
		if (this.problem) return;
		putJson(this.file, Object.fromEntries(map));
	}
	remove(uid: string) {
		const map = new Map(this.get());
		if (map.delete(uid)) this.write(map);
	}
}

const WEEK = 7 * 24 * 3600_000, TOMB_KEEP = 90 * 24 * 3600_000;
const isEnded = (s: string) => s === "done" || s === "dropped";
const old = (r: WorkRecord, now: number) => isEnded(r.local.state) && r.local.ended !== undefined && now - Date.parse(r.local.ended) >= WEEK;

/** The sweep (spec §5): ended records 7 days old leave `records/` (archived when local-only, removed when bound, since the remote holds their history), each leaving a
 * tomb so its `item:` and `ticket:` waiters stay reached; tombs nobody waits on, of a live record that has not ended, or swept 90 days ago, are pruned. A record busy at the time is skipped until the next sweep. */
export function sweepStore(store: SyncStore, now: number): { archived: string[]; removed: string[] } {
	// With tombs.json unreadable, a swept record's waiters would lose its state: sweep nothing until a person repairs the file (list() reports it).
	if (store.tombCache.get() && store.tombCache.problem) return { archived: [], removed: [] };
	const picks = store.list({ reach: true }).records.filter((r) => old(r, now));
	const archived: string[] = [], removed: string[] = [];
	store.withLock("_store", () => {
		const cache = store.tombCache;
		if (cache.get() && cache.problem) return;
		const tombs = new Map(cache.get());
		// The previous tomb of each uid this pass wrote, to put back if the record is not moved after all.
		const added = new Map<string, Tomb | undefined>();
		for (const r of picks) {
			const was = tombs.get(r.uid);
			// A tomb left by an earlier sweep (a reopen whose tomb removal met a busy store lock) is rewritten from the record as it ended now.
			if (was && was.state === r.local.state && was.ended === r.local.ended) continue;
			tombs.set(r.uid, { state: r.local.state as Tomb["state"], ended: r.local.ended as string, swept: new Date(now).toISOString(), ...(r.remote ? { remote: { source: r.remote.source, target: r.remote.target, id: r.remote.id } } : {}) });
			added.set(r.uid, was);
		}
		const putBack = (uid: string) => {
			if (!added.has(uid)) return;
			const was = added.get(uid);
			if (was) tombs.set(uid, was);
			else tombs.delete(uid);
		};
		if (added.size) cache.write(tombs);
		for (const r of picks) {
			const live = join(store.recordsDir, `${r.uid}.json`);
			try {
				store.withLock(
					r.uid,
					() => {
						const got = readRecordFile(live, r.uid);
						if (!got || "bad" in got || !old(got.rec, now)) return putBack(r.uid);
						if (got.rec.remote) removed.push(r.uid);
						else {
							putJson(join(store.archiveDir, `${r.uid}.json`), got.rec);
							archived.push(r.uid);
						}
						rmSync(live, { force: true });
					},
					{ waitMs: 0, readStarts: false },
				);
			} catch (e) {
				if (!(e instanceof StoreBusy)) throw e;
				putBack(r.uid);
			}
		}
		const liveRecords = store.list({ reach: true }).records;
		const reopened = new Set(liveRecords.filter((r) => !isEnded(r.local.state)).map((r) => r.uid));
		const waited = new Set(liveRecords.flatMap((r) => r.local.waits ?? []));
		for (const [uid, t] of [...tombs]) {
			const awaited = waited.has(`item:${uid}`) || (t.remote !== undefined && waited.has(`ticket:${t.remote.id}`));
			if (!awaited || reopened.has(uid) || now - Date.parse(t.swept) >= TOMB_KEEP) tombs.delete(uid);
		}
		if (JSON.stringify(Object.fromEntries(tombs)) !== JSON.stringify(Object.fromEntries(cache.get()))) cache.write(tombs);
	});
	return { archived, removed };
}
