// Ownership (spec §4): one writer per field at a time. Pure: reads only the two records.
import { ended, LOG_KEEP, type FieldPath, type Holder, type Writer, type WorkRecord } from "./schema.js";

export function deepEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
	if (Array.isArray(a) !== Array.isArray(b)) return false;
	if (Array.isArray(a)) {
		const bb = b as unknown[];
		return a.length === bb.length && a.every((x, i) => deepEqual(x, bb[i]));
	}
	const ka = Object.keys(a).filter((k) => (a as Record<string, unknown>)[k] !== undefined);
	const kb = Object.keys(b).filter((k) => (b as Record<string, unknown>)[k] !== undefined);
	return ka.length === kb.length && ka.every((k) => deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}
const keys = (...os: (Record<string, unknown> | undefined)[]) => [...new Set(os.flatMap((o) => (o ? Object.keys(o) : [])))];
const withoutTodo = (h: Holder | undefined) => {
	if (!h) return h;
	const { todo: _todo, ...rest } = h as Record<string, unknown>;
	return rest;
};

/** The field paths that differ: top-level fields, `local.<key>` (with `local.holder.todo` apart), `ext.<namespace>`. `updated` is the store's and not compared. */
export function changedFields(before: WorkRecord, after: WorkRecord): FieldPath[] {
	const out: FieldPath[] = [];
	for (const k of keys(before, after)) {
		if (k === "updated") continue;
		const a = before[k], b = after[k];
		if (k === "local") {
			const la = a as Record<string, unknown>, lb = b as Record<string, unknown>;
			for (const lk of keys(la, lb)) {
				if (deepEqual(la?.[lk], lb?.[lk])) continue;
				if (lk === "holder" && la?.holder && lb?.holder && deepEqual(withoutTodo(la.holder as Holder), withoutTodo(lb.holder as Holder))) out.push("local.holder.todo");
				else out.push(`local.${lk}`);
			}
		} else if (k === "ext") {
			const ea = a as Record<string, unknown> | undefined, eb = b as Record<string, unknown> | undefined;
			for (const ns of keys(ea, eb)) if (!deepEqual(ea?.[ns], eb?.[ns])) out.push(`ext.${ns}`);
		} else if (!deepEqual(a, b)) out.push(k);
	}
	return out;
}

const isPrefix = (head: unknown[], whole: unknown[]) => head.length <= whole.length && head.every((x, i) => deepEqual(x, whole[i]));
/** Appending only. */
const appended = (a: unknown[] | undefined, b: unknown[] | undefined) => isPrefix(a ?? [], b ?? []);
/** Appending, with entries trimmed from the head only while the log stays full (the store keeps the newest LOG_KEEP). */
function logAppended(a: unknown[] | undefined, b: unknown[] | undefined): boolean {
	const before = a ?? [], after = b ?? [];
	for (let k = 0; k <= before.length; k++) if (isPrefix(before.slice(k), after)) return k === 0 || after.length >= LOG_KEEP;
	return false;
}

/** The side that writes for a holder: sb (`pool`) for a session or a device, ttt for a user. */
const side = (h: Holder | undefined): Writer | undefined => (h ? (h.kind === "user" ? "ttt" : "pool") : undefined);

/** Whether the state, holder and ended change from `before` to `after` is one this writer may make. */
function transitionAllowed(writer: Writer, before: WorkRecord, after: WorkRecord): boolean {
	const b = before.local, a = after.local, bound = !!before.remote;
	const from = b.state, to = a.state;
	if (from === "open" && to === "claimed") return writer === side(a.holder);
	if (from === "claimed" && to === "open") return writer === side(b.holder);
	if (!ended(from) && to === "dropped") return writer === "pool" || writer === "ttt" || (writer === "sync" && bound);
	if (from === "claimed" && to === "done") return writer === side(b.holder) || (writer === "sync" && bound);
	// Row 18 for an unheld record: whoever may drop it may also end it done (sb's `pool done`, ttt's Done on a local record); sync when the remote closes.
	if ((from === "open" || from === "backlog") && to === "done") return writer === "pool" || (writer === "ttt" && !bound) || (writer === "sync" && bound);
	if (!ended(from) && to === "done") return writer === "sync" && bound;
	if ((from === "open" && to === "backlog") || (from === "backlog" && to === "open")) return writer === "ttt";
	if (ended(from) && to === "open") return bound ? writer === "sync" : writer === "ttt";
	// Row 22, a hand: the holder changes within its kind, by the holder's side (sb's mirror may hand a session too).
	if (from === "claimed" && to === "claimed" && b.holder && a.holder && b.holder.kind === a.holder.kind && b.ended === a.ended)
		return writer === side(b.holder) || (b.holder.kind === "session" && writer === "mirror");
	return false;
}

const CONTENT = ["title", "body", "check", "points", "priority", "cwd"];
const POOL_ONLY = ["local.every", "local.due", "local.cars", "local.trains", "local.holder.todo"];

/** Every field path this writer may change between these two records (spec §4, the ownership table). */
export function allowed(writer: Writer, before: WorkRecord, after: WorkRecord): ReadonlySet<FieldPath> {
	const out = new Set<FieldPath>();
	// 0.2.1, `local.reach`: the boss, 12/11 (tower dispatch A1) 「維持現在的範圍」 and (A3) 「ttt 不能取消」. On a record that carries it, or gets it,
	// ttt and sync write nothing (B2's drop included). Only pool sets it, on an open record; nobody removes or changes it.
	const bReach = before.local.reach, aReach = after.local.reach;
	if ((bReach !== undefined || aReach !== undefined) && (writer === "ttt" || writer === "sync")) return out;
	if (bReach === undefined && aReach !== undefined && writer === "pool" && before.local.state === "open") out.add("local.reach");
	const b = before.local, a = after.local;
	const state = b.state, hk = b.holder?.kind;
	const add = (...ps: FieldPath[]) => ps.forEach((p) => out.add(p));
	if (appended(b.notes, a.notes)) add("local.notes");
	if (logAppended(b.log, a.log)) add("local.log");
	// title, body, check, points, priority, cwd
	if (!ended(state)) {
		const may = state === "open" || state === "backlog" ? writer === "pool" || writer === "ttt" : writer === side(b.holder);
		if (may) add(...CONTENT.map((k) => `local.${k}`));
	}
	// state, holder, ended
	const moved = b.state !== a.state || !deepEqual(withoutTodo(b.holder), withoutTodo(a.holder)) || b.ended !== a.ended;
	if (moved && transitionAllowed(writer, before, after)) add("local.state", "local.holder", "local.ended");
	// waits, until
	const isReturn = state === "claimed" && a.state === "open";
	if (state === "open" || state === "backlog") {
		if (writer === "pool" || writer === "ttt") add("local.waits", "local.until");
	} else if (state === "claimed") {
		const owner: Writer = hk === "session" ? "mirror" : hk === "user" ? "ttt" : "pool";
		if (writer === owner || (isReturn && writer === side(b.holder))) add("local.waits", "local.until");
	}
	if (writer === "watch") add("local.reached");
	// for: {session, until} by pool; {user} by ttt on open or backlog records
	const kinds = new Set([b.for, a.for].filter(Boolean).map((f) => ("user" in f! ? "user" : "session")));
	// A ttt hand of a user-held record moves for {user} to the new holder in the same write.
	const handToUser = state === "claimed" && b.holder?.kind === "user" && a.holder?.kind === "user" && a.holder.user !== b.holder.user && a.for && "user" in a.for && a.for.user === a.holder.user;
	if (handToUser && writer === "ttt" && kinds.size === 1 && kinds.has("user")) add("local.for");
	if (kinds.size === 1) {
		if (kinds.has("session") && writer === "pool") add("local.for");
		if (kinds.has("user") && writer === "ttt" && (state === "open" || state === "backlog")) add("local.for");
	}
	if (writer === "pool") add(...POOL_ONLY);
	// remote: sync binds and refreshes; unbinding and rebinding to another ticket are refused
	const br = before.remote, ar = after.remote;
	if (writer === "sync" && ar && (!br || (br.source === ar.source && br.target === ar.target && br.id === ar.id))) add("remote");
	if (writer === "pool" || writer === "mirror" || writer === "watch") add("ext.sb");
	if (writer === "ttt" || writer === "sync") add("ext.ttt");
	return out;
}
