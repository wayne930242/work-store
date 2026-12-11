import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Holder, Local, Remote, WorkRecord } from "../src/schema.js";

let n = 0;
const B32 = "abcdefghijklmnopqrstuvwxyz234567";
export function uid(): string {
	n++;
	let x = n, s = "";
	for (let i = 0; i < 10; i++) {
		s = B32[x % 32] + s;
		x = Math.floor(x / 32);
	}
	return `p_${s}`;
}
export const storeDir = () => join(mkdtempSync(join(tmpdir(), "ws-store-")), "work");
export const T0 = Date.parse("2026-12-11T04:00:00.000Z");
export const iso = (ms: number) => new Date(ms).toISOString();
export const H = 3600_000, MIN = 60_000, DAY = 24 * H;

export const SESSION: Holder = { kind: "session", session: "01a253b4-aaaa", name: "api" };
export const USER: Holder = { kind: "user", user: "weihung" };
export const DEVICE: Holder = { kind: "device", device: "box2", label: "Box 2" };
export const REMOTE: Remote = { source: "linear", target: "MP", id: "MP-6804", url: "https://linear.app/x/MP-6804" };

/** A valid record in the given state; `holder` defaults to a session for `claimed`, `ended` is set for done and dropped. */
export function record(o: { state?: Local["state"]; holder?: Holder; remote?: Remote; local?: Partial<Local>; uid?: string; alias?: string; extra?: Record<string, unknown> } = {}): WorkRecord {
	const state = o.state ?? "open";
	const local: Local = {
		state,
		title: "Port the parser",
		...(state === "claimed" ? { holder: o.holder ?? SESSION } : {}),
		...(state === "done" || state === "dropped" ? { ended: iso(T0) } : {}),
		...o.local,
	};
	return {
		v: 1,
		uid: o.uid ?? uid(),
		alias: o.alias ?? `L-${n}`,
		aliases: [],
		created: iso(T0),
		updated: iso(T0),
		local,
		...(o.remote ? { remote: o.remote } : {}),
		...o.extra,
	};
}
/** Writes a record file straight into the store folder, as another writer would have. */
export function plant(dir: string, r: unknown, name?: string, sub = "records") {
	mkdirSync(join(dir, sub), { recursive: true });
	const file = join(dir, sub, `${name ?? (r as WorkRecord).uid}.json`);
	writeFileSync(file, typeof r === "string" ? r : JSON.stringify(r));
	return file;
}
