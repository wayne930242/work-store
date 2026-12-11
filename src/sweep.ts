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
			this.map = new Map();
			return this.map;
		}
		if (stamp !== this.seen) {
			const raw = readJsonIfAny(this.file) as Record<string, Tomb> | undefined;
			this.map = new Map(Object.entries(raw ?? {}));
			this.seen = stamp;
		}
		return this.map;
	}
	/** Writes the whole map; callers hold the store lock. */
	write(map: ReadonlyMap<string, Tomb>) {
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
 * tomb so its `item:` and `ticket:` waiters stay reached; tombs nobody waits on, or swept 90 days ago, are pruned. A record busy at the time is skipped until the next sweep. */
export function sweepStore(store: SyncStore, now: number): { archived: string[]; removed: string[] } {
	const picks = store.list().records.filter((r) => old(r, now));
	const archived: string[] = [], removed: string[] = [];
	store.withLock("_store", () => {
		const cache = store.tombCache;
		const tombs = new Map(cache.get());
		const added = new Set<string>();
		for (const r of picks) {
			if (tombs.has(r.uid)) continue;
			tombs.set(r.uid, { state: r.local.state as Tomb["state"], ended: r.local.ended as string, swept: new Date(now).toISOString(), ...(r.remote ? { remote: { source: r.remote.source, target: r.remote.target, id: r.remote.id } } : {}) });
			added.add(r.uid);
		}
		if (added.size) cache.write(tombs);
		for (const r of picks) {
			const live = join(store.recordsDir, `${r.uid}.json`);
			try {
				store.withLock(
					r.uid,
					() => {
						const got = readRecordFile(live, r.uid);
						if (!got || "bad" in got || !old(got.rec, now)) {
							if (added.has(r.uid)) tombs.delete(r.uid);
							return;
						}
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
				if (added.has(r.uid)) tombs.delete(r.uid);
			}
		}
		const waited = new Set(store.list().records.flatMap((r) => r.local.waits ?? []));
		for (const [uid, t] of [...tombs]) {
			const awaited = waited.has(`item:${uid}`) || (t.remote !== undefined && waited.has(`ticket:${t.remote.id}`));
			if (!awaited || now - Date.parse(t.swept) >= TOMB_KEEP) tombs.delete(uid);
		}
		const before = cache.get();
		if (tombs.size !== before.size || [...tombs.keys()].some((k) => !before.has(k))) cache.write(tombs);
	});
	return { archived, removed };
}
