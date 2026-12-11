// Blocks and claimability (spec §6). Pure: no `node:` import.
import type { Binding, LinkState, Tomb, WorkRecord } from "./schema.js";

export interface RuleCtx {
	now: number;
	/** Who would claim. sb never passes `user` (B1): an agent is not a person. */
	who?: { session?: string; user?: string; device?: string };
	/** A link's state from the store (`linkStateFrom`); undefined falls back to the record's `local.reached`, then `open`. */
	link: (token: string) => LinkState | undefined;
	/** The poster's approval of a pull (§12): lifts only the `for.session` part of `directed`. */
	approvedBy?: string;
	/** 0.2.1: the sessions a record with `local.reach` is offered to; the pool writer fills it from its own facts. */
	offered?: readonly string[];
}
export type BlockKind = "after" | "link" | "time" | "directed" | "due" | "reach";
export interface Block {
	kind: BlockKind;
	text: string;
	tokens?: string[];
}

const ms = (t: string | undefined) => (t === undefined ? undefined : Date.parse(t));
export function linkState(r: WorkRecord, ctx: RuleCtx, token: string): LinkState {
	return ctx.link(token) ?? r.local.reached?.[token]?.state ?? "open";
}
/** Every reason the record cannot be claimed now, in order: after, link, time, directed, due, reach. */
export function blocks(r: WorkRecord, ctx: RuleCtx): Block[] {
	const out: Block[] = [];
	const l = r.local;
	const waits = l.waits ?? [];
	const notLanded = (t: string) => linkState(r, ctx, t) !== "landed";
	const after = waits.filter((t) => t.startsWith("item:") && notLanded(t));
	const link = waits.filter((t) => !t.startsWith("item:") && notLanded(t));
	if (after.length) out.push({ kind: "after", text: `waits on ${after.join(", ")}`, tokens: after });
	if (link.length) out.push({ kind: "link", text: `waits on ${link.join(", ")}`, tokens: link });
	const until = ms(l.until);
	if (until !== undefined && until > ctx.now) out.push({ kind: "time", text: `blocked until ${l.until}` });
	const f = l.for;
	if (f && "user" in f) {
		if (ctx.who?.user !== f.user) out.push({ kind: "directed", text: `assigned to ${f.user}` });
	} else if (f && "session" in f) {
		const end = ms(f.until);
		if (end !== undefined && ctx.now < end && ctx.who?.session !== f.session && !ctx.approvedBy) out.push({ kind: "directed", text: `directed at session ${f.session} until ${f.until}` });
	}
	const due = ms(l.due);
	if (l.every !== undefined && due !== undefined && due > ctx.now) out.push({ kind: "due", text: `next due ${l.due}` });
	// The boss, 12/11 (tower dispatch A1): 「維持現在的範圍」. Offered work keeps today's reach, so only the offered sessions may claim it;
	// a person or device is always blocked, and approvedBy never lifts it.
	if (l.reach !== undefined) {
		const s = ctx.who?.session;
		if (!s || ctx.who?.user !== undefined || ctx.who?.device !== undefined || !(ctx.offered ?? []).includes(s)) out.push({ kind: "reach", text: "offered to named sessions only" });
	}
	return out;
}
/** Open and unblocked. Held, backlog and ended records never are. */
export function claimable(r: WorkRecord, ctx: RuleCtx): boolean {
	return r.local.state === "open" && blocks(r, ctx).length === 0;
}

const ofState = (s: string): LinkState => (s === "done" ? "landed" : s === "dropped" ? "dropped" : "open");
/** Resolves `item:` links from the records (done → landed, dropped → dropped, else open) and `ticket:` links from an ended bound record, then from the tombs of swept
 * records. With `binding`, a `ticket:` matches only a remote of its source and one of its targets (§7). Anything else is undefined, so `blocks` falls back to the waiter's `local.reached`. */
export function linkStateFrom(records: readonly WorkRecord[], tombs: ReadonlyMap<string, Tomb>, binding?: Binding): (token: string) => LinkState | undefined {
	const inBinding = (r: { source: string; target: string }) => !binding || (r.source === binding.source && binding.targets.includes(r.target));
	const byUid = new Map<string, WorkRecord>(), byTicket = new Map<string, WorkRecord>(), tombByTicket = new Map<string, Tomb>();
	for (const r of records) {
		byUid.set(r.uid, r);
		if (r.remote && inBinding(r.remote)) byTicket.set(r.remote.id, r);
	}
	for (const t of tombs.values()) if (t.remote && inBinding(t.remote)) tombByTicket.set(t.remote.id, t);
	return (token) => {
		if (token.startsWith("item:")) {
			const id = token.slice(5), r = byUid.get(id);
			if (r) return ofState(r.local.state);
			const t = tombs.get(id);
			return t ? ofState(t.state) : undefined;
		}
		if (token.startsWith("ticket:")) {
			const id = token.slice(7), r = byTicket.get(id);
			if (r) return r.local.state === "done" || r.local.state === "dropped" ? ofState(r.local.state) : undefined;
			const t = tombByTicket.get(id);
			return t ? ofState(t.state) : undefined;
		}
		return undefined;
	};
}
