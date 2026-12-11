import { statSync } from "node:fs";
import { putJson, readJsonIfAny } from "./fsutil.js";
import type { Tomb } from "./schema.js";
import type { SyncStore } from "./store.js";

/** `tombs.json`, read once and kept until its mtime (or inode, or size) changes, so a minute look costs one `stat`. */
export class TombCache {
	private seen: string | undefined;
	private map: ReadonlyMap<string, Tomb> = new Map();
	constructor(private readonly file: string) {}
	private stamp(): string | undefined {
		try {
			const s = statSync(this.file);
			return `${s.mtimeMs}:${s.ino}:${s.size}`;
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

export function sweepStore(_store: SyncStore, _now: number): { archived: string[]; removed: string[] } {
	throw new Error("sweep is not built yet");
}
