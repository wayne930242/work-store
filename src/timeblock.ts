// The time-block lifecycle (spec §6): the states a piece of work passes through and every transition between them. Pure: no `node:` import.
import type { WorkRecord } from "./schema.js";

export type LifeState = "todo-blocked" | "todo-ready" | "backlog" | "pool-blocked" | "pool-open" | "ttt-blocked" | "ttt-open" | "claimed" | "ended";
export type TimeEvent = "arrive" | "move" | "bind" | "claim" | "return" | "park" | "unpark" | "shelve" | "unshelve" | "end" | "reopen" | "hand";
export const LIFE_STATES: readonly LifeState[] = ["todo-blocked", "todo-ready", "backlog", "pool-blocked", "pool-open", "ttt-blocked", "ttt-open", "claimed", "ended"];
/** What a transition depends on. `until` in ms (null: none), `bound`: the record has (or gets) a remote, `binding`: store.json has a binding, `byHand`: a move a person or agent asked for. */
export interface TimeFacts {
	now: number;
	until?: number | null;
	bound?: boolean;
	binding?: boolean;
	byHand?: boolean;
}
export interface Transition {
	row: string;
	from: readonly LifeState[];
	event: TimeEvent;
	to: readonly LifeState[];
	facts: string;
}
export type RefusalCode = "transition" | "blocks" | "holder" | "bound" | "binding" | "cross-source" | "invalid" | "reach";
export interface Refusal {
	refused: true;
	code: RefusalCode;
	reason: string;
}
export const refuse = (code: RefusalCode, reason: string): Refusal => ({ refused: true, code, reason });
export const isRefusal = (v: unknown): v is Refusal => typeof v === "object" && v !== null && (v as Refusal).refused === true;

const OPEN_BLOCKED: LifeState[] = ["pool-open", "ttt-open", "pool-blocked", "ttt-blocked"];
/** Every row. Rows 1–8 are the shared-pool spec's (2b added for projects without a binding); 9–22 are the store's own operations. */
export const TIME_BLOCK: readonly Transition[] = [
	{ row: "1", from: ["todo-blocked"], event: "arrive", to: ["todo-ready"], facts: "the time arrives; told once" },
	{ row: "2", from: ["todo-blocked"], event: "move", to: ["pool-blocked"], facts: "until less than 24 h away; sb offers the move past 30 min, a move by hand under 30 min is allowed" },
	{ row: "2b", from: ["todo-blocked"], event: "move", to: ["pool-blocked"], facts: "any future until when store.json has no binding" },
	{ row: "3", from: ["todo-blocked"], event: "move", to: ["ttt-blocked"], facts: "until 24 h or more away and a binding set: moved and bound in one step" },
	{ row: "4", from: ["pool-blocked"], event: "bind", to: ["ttt-blocked"], facts: "the block outlasts 24 h, or any promotion" },
	{ row: "5", from: ["pool-blocked"], event: "arrive", to: ["pool-open"], facts: "the poster is told once" },
	{ row: "6", from: ["ttt-blocked"], event: "arrive", to: ["ttt-open"], facts: "" },
	{ row: "7", from: ["pool-open"], event: "claim", to: ["claimed"], facts: "" },
	{ row: "8", from: ["ttt-open"], event: "claim", to: ["claimed"], facts: "" },
	{ row: "9", from: ["todo-ready"], event: "move", to: ["pool-open"], facts: "a plain todo move to the pool" },
	{ row: "10", from: ["claimed"], event: "return", to: OPEN_BLOCKED, facts: "by remote and by the carried until" },
	{ row: "11", from: ["pool-open", "pool-blocked"], event: "park", to: ["pool-blocked"], facts: "untilOp with any future time (a blocked record re-parks, earlier or later)" },
	{ row: "12", from: ["ttt-open", "ttt-blocked"], event: "park", to: ["ttt-blocked"], facts: "the same" },
	{ row: "13", from: ["pool-blocked", "ttt-blocked", "pool-open", "ttt-open"], event: "unpark", to: ["pool-open", "ttt-open"], facts: "untilOp clears until or sets a past time (an open record clears a stale one)" },
	{ row: "14", from: ["pool-open"], event: "bind", to: ["ttt-open"], facts: "promotion by a D7 rule" },
	{ row: "15", from: ["claimed", "backlog"], event: "bind", to: ["claimed", "backlog"], facts: "promotion while held, or of a backlog record: the same state" },
	{ row: "16", from: OPEN_BLOCKED, event: "shelve", to: ["backlog"], facts: "ttt only" },
	{ row: "17", from: ["backlog"], event: "unshelve", to: OPEN_BLOCKED, facts: "ttt only; *-blocked with a future until" },
	{ row: "18", from: ["backlog", ...OPEN_BLOCKED, "claimed"], event: "end", to: ["ended"], facts: "done or dropped" },
	{ row: "19", from: ["ended"], event: "reopen", to: OPEN_BLOCKED, facts: "ttt on local-only records; sync when the bound remote reopens; the tomb is removed" },
	{ row: "20", from: ["claimed"], event: "park", to: ["claimed"], facts: "untilOp on a held record by its holder's side; the todo or holder carries the block" },
	{ row: "20", from: ["claimed"], event: "unpark", to: ["claimed"], facts: "the same" },
	{ row: "21", from: ["backlog"], event: "park", to: ["backlog"], facts: "untilOp on a backlog record; the until applies once it is unshelved" },
	{ row: "21", from: ["backlog"], event: "unpark", to: ["backlog"], facts: "the same" },
	{ row: "22", from: ["claimed"], event: "hand", to: ["claimed"], facts: "the holder changes within its kind, written by the holder's side" },
];

const DAY = 24 * 3600_000, OFFER = 30 * 60_000;
const future = (f: TimeFacts) => f.until !== undefined && f.until !== null && f.until > f.now;
const family = (f: TimeFacts, blocked: boolean): LifeState => `${f.bound ? "ttt" : "pool"}-${blocked ? "blocked" : "open"}` as LifeState;
function target(s: LifeState, e: TimeEvent, f: TimeFacts): LifeState | Refusal {
	switch (e) {
		case "arrive":
			if (future(f)) return refuse("transition", "the time has not arrived");
			return s === "todo-blocked" ? "todo-ready" : s === "pool-blocked" ? "pool-open" : "ttt-open";
		case "move": {
			if (s === "todo-ready") return "pool-open";
			if (!future(f)) return refuse("transition", "a time-blocked todo moves only with a future until");
			const left = (f.until as number) - f.now;
			if (!f.binding) return "pool-blocked";
			if (left >= DAY) return "ttt-blocked";
			if (left < OFFER && !f.byHand) return refuse("transition", "sb offers the move only past 30 minutes; a shorter one is moved by hand");
			return "pool-blocked";
		}
		case "bind":
			return s === "pool-blocked" ? "ttt-blocked" : s === "pool-open" ? "ttt-open" : s;
		case "claim":
			return "claimed";
		case "return":
		case "unshelve":
		case "reopen":
			return family(f, future(f));
		case "park":
			if (s === "claimed" || s === "backlog") return s;
			if (!future(f)) return refuse("transition", "park needs a future until");
			return s.startsWith("pool-") ? "pool-blocked" : "ttt-blocked";
		case "unpark":
			if (s === "claimed" || s === "backlog") return s;
			if (future(f)) return refuse("transition", "unpark needs no until or a past one");
			return s.startsWith("pool-") ? "pool-open" : "ttt-open";
		case "shelve":
			return "backlog";
		case "end":
			return "ended";
		case "hand":
			return "claimed";
	}
}
/** The state an event leads to, or a refusal when no row of TIME_BLOCK lists it with these facts. */
export function step(s: LifeState, e: TimeEvent, f: TimeFacts): LifeState | Refusal {
	const rows = TIME_BLOCK.filter((t) => t.event === e && t.from.includes(s));
	if (!rows.length) return refuse("transition", `${s} has no ${e} transition`);
	const to = target(s, e, f);
	if (isRefusal(to)) return to;
	return rows.some((t) => t.to.includes(to)) ? to : refuse("transition", `${s} → ${to} on ${e} is not listed`);
}
/** Where a record stands: ended, backlog, claimed (whatever until says: the todo carries the block), else pool-* or ttt-* by remote, blocked while until is ahead. */
export function phase(r: WorkRecord, now: number): LifeState {
	const l = r.local;
	if (l.state === "done" || l.state === "dropped") return "ended";
	if (l.state === "backlog") return "backlog";
	if (l.holder) return "claimed";
	const until = l.until === undefined ? undefined : Date.parse(l.until);
	return family({ now, until: until ?? null, bound: !!r.remote }, until !== undefined && until > now);
}
/** Where a piece of work is: a session's todo (todo-* and claimed), the pool, ttt, or nowhere once ended. A backlog record is where its binding puts it. */
export function location(s: LifeState, bound = false): "todo" | "pool" | "ttt" | undefined {
	if (s === "ended") return undefined;
	if (s === "claimed" || s.startsWith("todo-")) return "todo";
	if (s === "backlog") return bound ? "ttt" : "pool";
	return s.startsWith("ttt-") ? "ttt" : "pool";
}
