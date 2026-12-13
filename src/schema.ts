// Record schema v1 (spec §4): the types and the validator. Pure: no `node:` import.

/** `itsaplan` (0.3.0) is It's a Plan: its target is `<site>/<project>` (see `targetProblem`). */
export type Source = "linear" | "github" | "gitlab" | "trello" | "itsaplan";
export type LocalState = "backlog" | "open" | "claimed" | "done" | "dropped";
export type Priority = "urgent" | "high" | "normal" | "low";
export type LinkState = "open" | "landed" | "dropped" | "returned";
/** sb acting for a session or its server (`pool`), sb copying the holder's todo (`mirror`), sb's link resolver (`watch`), a person through ttt (`ttt`), ttt's remote sync (`sync`). */
export type Writer = "pool" | "mirror" | "watch" | "ttt" | "sync";
export const WRITERS: readonly Writer[] = ["pool", "mirror", "watch", "ttt", "sync"];
export type FieldPath = string;

export type Holder =
	| { kind: "session"; session: string; name?: string; todo?: boolean; [k: string]: unknown }
	| { kind: "user"; user: string; name?: string; [k: string]: unknown }
	| { kind: "device"; device: string; label: string; [k: string]: unknown };
export type For = { session: string; until: string; [k: string]: unknown } | { user: string; [k: string]: unknown };
export interface Note {
	at: string;
	text: string;
	by?: Record<string, unknown>;
	[k: string]: unknown;
}
export interface LogEntry {
	at: string;
	what: string;
	by?: string;
	why?: string;
	[k: string]: unknown;
}
export interface RemoteCache {
	title?: string;
	status?: string;
	type?: string;
	priority?: number;
	assignee?: string;
	read?: string;
	[k: string]: unknown;
}
export interface Remote {
	source: Source;
	target: string;
	id: string;
	url?: string;
	created?: string;
	bound?: string;
	cache?: RemoteCache;
	[k: string]: unknown;
}
export interface Local {
	state: LocalState;
	title: string;
	body?: string;
	check?: string;
	points?: number;
	priority?: Priority;
	cwd?: string;
	holder?: Holder;
	waits?: string[];
	reached?: Record<string, { state: LinkState; at?: string; [k: string]: unknown }>;
	until?: string;
	for?: For;
	every?: number;
	due?: string;
	cars?: string[];
	trains?: string[];
	notes?: Note[];
	log?: LogEntry[];
	ended?: string;
	/** 0.2.1: work offered to named sessions only, not to the board (spec §4). Set by `pool`, never removed. */
	reach?: "offered";
	[k: string]: unknown;
}
export interface WorkRecord {
	v: 1;
	uid: string;
	alias: string;
	aliases: string[];
	created: string;
	updated: string;
	by?: Record<string, unknown>;
	local: Local;
	remote?: Remote;
	ext?: Record<string, Record<string, unknown>>;
	[k: string]: unknown;
}
/** A swept record's final state, kept so its `item:` and `ticket:` waiters stay reached (spec §5). */
export interface Tomb {
	state: "done" | "dropped";
	ended: string;
	swept: string;
	remote?: { source: Source; target: string; id: string };
}
export interface Binding {
	source: Source;
	targets: string[];
}
/** `store.json` plus `counter.json`'s prefix and next number. */
export interface StoreInfo {
	v: 1;
	root: string;
	key: string;
	remoteKeys: string[];
	binding?: Binding;
	ext: Record<string, unknown>;
	prefix: string;
	next: number;
}
/** What `create` takes: the store mints `v`, `alias` and `updated`, and `uid`, `aliases` and `created` unless a migration passes them. */
export interface NewRecord {
	uid?: string;
	aliases?: string[];
	created?: string;
	/** A migration may keep the source's last change time; defaults to now. */
	updated?: string;
	by?: Record<string, unknown>;
	local: Local;
	remote?: Remote;
	ext?: Record<string, Record<string, unknown>>;
	[k: string]: unknown;
}
export interface Bad {
	file: string;
	reason: string;
}

export const UID = /^p_[a-z2-7]{10}$/;
export const PREFIX = /^[A-Z][A-Z0-9]{0,9}$/;
export const ALIAS = /^[A-Z][A-Z0-9]{0,9}-[1-9][0-9]*$/;
export const STATES: readonly LocalState[] = ["backlog", "open", "claimed", "done", "dropped"];
export const SOURCES: readonly Source[] = ["linear", "github", "gitlab", "trello", "itsaplan"];
const PRIORITIES: readonly Priority[] = ["urgent", "high", "normal", "low"];
const LINK_STATES: readonly LinkState[] = ["open", "landed", "dropped", "returned"];
export const MIN_EVERY = 5 * 60_000, MAX_EVERY = 7 * 24 * 3600_000, LOG_KEEP = 20;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isTime = (v: unknown) => isStr(v) && !Number.isNaN(Date.parse(v));
const strs = (v: unknown) => Array.isArray(v) && v.every(isStr);
export const ended = (s: LocalState) => s === "done" || s === "dropped";

function holderProblem(h: unknown): string | undefined {
	if (!isObj(h)) return "holder is not an object";
	if (h.name !== undefined && !isStr(h.name)) return "holder.name is not a string";
	if (h.kind === "session") return !isStr(h.session) || !h.session ? "holder.session is missing" : h.todo !== undefined && typeof h.todo !== "boolean" ? "holder.todo is not a boolean" : undefined;
	if (h.kind === "user") return !isStr(h.user) || !h.user ? "holder.user is missing" : undefined;
	if (h.kind === "device") return !isStr(h.device) || !h.device || !isStr(h.label) ? "holder.device or label is missing" : undefined;
	return "holder.kind is not session, user or device";
}
function localProblem(l: unknown): string | undefined {
	if (!isObj(l)) return "local is not an object";
	if (!STATES.includes(l.state as LocalState)) return "local.state is not a known state";
	if (!isStr(l.title)) return "local.title is not a string";
	for (const k of ["body", "check", "cwd"] as const) if (l[k] !== undefined && !isStr(l[k])) return `local.${k} is not a string`;
	if (l.points !== undefined && (typeof l.points !== "number" || !Number.isFinite(l.points) || l.points < 0)) return "local.points is not a number";
	if (l.priority !== undefined && !PRIORITIES.includes(l.priority as Priority)) return "local.priority is not a known tier";
	const state = l.state as LocalState;
	if ((state === "claimed") !== (l.holder !== undefined)) return "local.holder is present exactly when claimed";
	if (l.holder !== undefined) {
		const p = holderProblem(l.holder);
		if (p) return `local.${p}`;
	}
	if (ended(state) !== (l.ended !== undefined)) return "local.ended is present exactly when done or dropped";
	if (l.ended !== undefined && !isTime(l.ended)) return "local.ended is not a time";
	for (const k of ["waits", "cars", "trains"] as const) if (l[k] !== undefined && !strs(l[k])) return `local.${k} is not a list of strings`;
	if (l.reached !== undefined && (!isObj(l.reached) || !Object.values(l.reached).every((r) => isObj(r) && LINK_STATES.includes(r.state as LinkState)))) return "local.reached is not a map of link states";
	for (const k of ["until", "due"] as const) if (l[k] !== undefined && !isTime(l[k])) return `local.${k} is not a time`;
	if (l.for !== undefined) {
		const f = l.for;
		if (!isObj(f) || !(("session" in f && isStr(f.session) && isTime(f.until) && !("user" in f)) || ("user" in f && isStr(f.user) && !("session" in f)))) return "local.for is neither {session, until} nor {user}";
	}
	if (l.every !== undefined && (typeof l.every !== "number" || l.every < MIN_EVERY || l.every > MAX_EVERY)) return "local.every is outside 5 minutes to 7 days";
	if (l.reach !== undefined && l.reach !== "offered") return "local.reach is not \"offered\"";
	if (l.notes !== undefined && (!Array.isArray(l.notes) || !l.notes.every((n) => isObj(n) && isStr(n.at) && isStr(n.text)))) return "local.notes is not a list of {at, text}";
	if (l.log !== undefined && (!Array.isArray(l.log) || !l.log.every((n) => isObj(n) && isStr(n.at) && isStr(n.what)))) return "local.log is not a list of {at, what}";
	return undefined;
}
/** `<site>/<project>`: non-empty segments split by `/`, no whitespace, so no scheme (`https://` leaves an empty segment). */
const SITE_PROJECT = /^[^\s/]+(?:\/[^\s/]+)+$/;
/**
 * Why `target` cannot be a target of `source`, or undefined. An `itsaplan` target names the site and the project, so a ticket
 * maps to one site, project and number: `<site>/<project>`, the API root without its scheme and the project ref
 * (`plan.example.com/api/acme.MKT`, ticket `MKT-42`). Other sources' targets are any non-empty string.
 */
export function targetProblem(source: Source, target: string): string | undefined {
	if (source === "itsaplan" && !SITE_PROJECT.test(target)) return `an itsaplan target is <site>/<project>, not ${JSON.stringify(target)}`;
	return undefined;
}
function remoteProblem(r: unknown): string | undefined {
	if (!isObj(r)) return "remote is not an object";
	if (!SOURCES.includes(r.source as Source)) return `remote.source is not ${SOURCES.join(", ")}`;
	if (!isStr(r.target) || !r.target || !isStr(r.id) || !r.id) return "remote.target or id is missing";
	const tp = targetProblem(r.source as Source, r.target);
	if (tp) return `remote.target: ${tp}`;
	for (const k of ["url", "created", "bound"] as const) if (r[k] !== undefined && !isStr(r[k])) return `remote.${k} is not a string`;
	if (r.cache !== undefined && !isObj(r.cache)) return "remote.cache is not an object";
	return undefined;
}
/** The record it was given, unchanged (unknown fields at any level pass through), or the first problem found. */
export function validate(raw: unknown): WorkRecord | { bad: string } {
	if (!isObj(raw)) return { bad: "not an object" };
	if (typeof raw.v === "number" && raw.v > 1) return { bad: `newer schema v${raw.v}` };
	if (raw.v !== 1) return { bad: "v is not 1" };
	if (!isStr(raw.uid) || !UID.test(raw.uid)) return { bad: "uid is not p_ and 10 base32" };
	if (!isStr(raw.alias) || !ALIAS.test(raw.alias)) return { bad: "alias is not PREFIX-n" };
	if (!strs(raw.aliases)) return { bad: "aliases is not a list of strings" };
	if (!isTime(raw.created) || !isTime(raw.updated)) return { bad: "created or updated is not a time" };
	if (raw.by !== undefined && !isObj(raw.by)) return { bad: "by is not an object" };
	const lp = localProblem(raw.local);
	if (lp) return { bad: lp };
	if (raw.remote !== undefined) {
		const rp = remoteProblem(raw.remote);
		if (rp) return { bad: rp };
	}
	// RV-R001: offered work is never a ttt ticket (bound), never a person's (assigned or held by a user), so its reach cannot hide either.
	const l = raw.local as Local;
	if (l.reach !== undefined && (raw.remote !== undefined || (l.for !== undefined && "user" in l.for) || l.holder?.kind === "user"))
		return { bad: "local.reach cannot sit with remote, for {user} or a user holder" };
	if (raw.ext !== undefined && (!isObj(raw.ext) || !Object.values(raw.ext).every(isObj))) return { bad: "ext is not a map of namespaces" };
	return raw as WorkRecord;
}
export const isBad = (v: WorkRecord | { bad: string }): v is { bad: string } => "bad" in v && !("uid" in v && "local" in v);
