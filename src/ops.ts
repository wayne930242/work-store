// Ops (spec §6): each computes the next record, checks step(phase(before), event) and refuses an unlisted transition or one that does not land on phase(after).
import { blocks, type RuleCtx } from "./blocks.js";
import { refuseCrossSource } from "./ids.js";
import type { Holder, LogEntry, Remote, StoreInfo, WorkRecord } from "./schema.js";
import { isRefusal, phase, refuse, step, type Refusal, type TimeEvent, type TimeFacts } from "./timeblock.js";

const iso = (ms: number) => new Date(ms).toISOString();
const clone = (r: WorkRecord): WorkRecord => JSON.parse(JSON.stringify(r)) as WorkRecord;
const untilMs = (r: WorkRecord) => (r.local.until === undefined ? null : Date.parse(r.local.until));
/** The facts of a transition, read from the record it lands on. */
export const factsOf = (after: WorkRecord, now: number, info?: StoreInfo): TimeFacts => ({ now, until: untilMs(after), bound: !!after.remote, ...(info ? { binding: !!info.binding } : {}) });
const tag = (h: Holder) => (h.kind === "session" ? `session:${h.session.slice(0, 8)}` : h.kind === "user" ? `user:${h.user}` : `device:${h.device}`);
const log = (r: WorkRecord, e: LogEntry) => void (r.local.log = [...(r.local.log ?? []), e]);

/** Checks the transition, then that `after` lands where `step` says. */
function land(before: WorkRecord, after: WorkRecord, event: TimeEvent, now: number, info?: StoreInfo): WorkRecord | Refusal {
	const to = step(phase(before, now), event, factsOf(after, now, info));
	if (isRefusal(to)) return to;
	const got = phase(after, now);
	return got === to ? after : refuse("transition", `${event} lands on ${got}, not ${to}`);
}

export function claimOp(r: WorkRecord, holder: Holder, ctx: RuleCtx, o: { approvedBy?: string } = {}): WorkRecord | Refusal {
	const next = clone(r);
	next.local.state = "claimed";
	next.local.holder = holder;
	log(next, { at: iso(ctx.now), what: "claimed", by: tag(holder) });
	const to = step(phase(r, ctx.now), "claim", factsOf(next, ctx.now));
	if (isRefusal(to)) return to;
	// RV-R004: offered work is claimed only by the session the ctx names, for itself.
	if (r.local.reach !== undefined && (holder.kind !== "session" || holder.session !== ctx.who?.session)) return refuse("reach", "offered work is claimed only by the offered session, for itself");
	const bl = blocks(r, { ...ctx, ...(o.approvedBy ? { approvedBy: o.approvedBy } : {}) });
	if (bl.length) return refuse("blocks", bl.map((b) => b.text).join("; "));
	return land(r, next, "claim", ctx.now);
}

export function releaseOp(r: WorkRecord, o: { now: number; why: string; outcome: "returned" | "done" | "dropped"; waits?: string[]; until?: string | null }): WorkRecord | Refusal {
	const next = clone(r);
	delete next.local.holder;
	if (o.outcome === "returned") {
		next.local.state = "open";
		if (o.waits !== undefined) {
			if (o.waits.length) next.local.waits = [...o.waits];
			else delete next.local.waits;
		}
		if (o.until === null) delete next.local.until;
		else if (o.until !== undefined) {
			if (Number.isNaN(Date.parse(o.until))) return refuse("invalid", `until ${o.until} is not a time`);
			next.local.until = o.until;
		}
	} else {
		next.local.state = o.outcome;
		next.local.ended = iso(o.now);
	}
	log(next, { at: iso(o.now), what: o.outcome, ...(o.why ? { why: o.why } : {}) });
	const event: TimeEvent = o.outcome === "returned" ? "return" : "end";
	const out = land(r, next, event, o.now);
	if (isRefusal(out)) return out;
	if (o.outcome === "returned" && !r.local.holder) return refuse("holder", "only a held record is returned");
	return out;
}

export function untilOp(r: WorkRecord, until: string | null, now: number): WorkRecord | Refusal {
	const next = clone(r);
	if (until === null) delete next.local.until;
	else {
		if (Number.isNaN(Date.parse(until))) return refuse("invalid", `until ${until} is not a time`);
		next.local.until = until;
	}
	log(next, { at: iso(now), what: until === null ? "until cleared" : `until ${until}` });
	return land(r, next, until !== null && Date.parse(until) > now ? "park" : "unpark", now);
}

export function bindOp(r: WorkRecord, remote: Remote, info: StoreInfo, now: number): WorkRecord | Refusal {
	if (r.remote) return refuse("bound", `already bound to ${r.remote.source} ${r.remote.id}`);
	// A1 「維持現在的範圍」: offered work never reaches the board, so it is never promoted to a ticket.
	if (r.local.reach !== undefined) return refuse("reach", "offered work is never bound to a remote ticket");
	const next = clone(r);
	next.remote = { ...remote, bound: iso(now) };
	log(next, { at: iso(now), what: `bound ${remote.source} ${remote.id}` });
	const out = land(r, next, "bind", now, info);
	if (isRefusal(out)) return out;
	return refuseCrossSource(next, info, "bind") ?? out;
}

export function shelveOp(r: WorkRecord, to: "backlog" | "open", now: number): WorkRecord | Refusal {
	const next = clone(r);
	next.local.state = to;
	log(next, { at: iso(now), what: to === "backlog" ? "shelved" : "unshelved" });
	return land(r, next, to === "backlog" ? "shelve" : "unshelve", now);
}

export function reopenOp(r: WorkRecord, now: number): WorkRecord | Refusal {
	const next = clone(r);
	next.local.state = "open";
	delete next.local.ended;
	delete next.local.holder;
	log(next, { at: iso(now), what: "reopened" });
	return land(r, next, "reopen", now);
}

const sameHolder = (a: Holder, b: Holder) =>
	a.kind === b.kind && (a.kind === "session" ? a.session === (b as typeof a).session : a.kind === "user" ? a.user === (b as typeof a).user : a.device === (b as typeof a).device);
/** Row 22: the holder changes within its kind (a session handing to a session, a device to a device, a user to a user). A user hand also moves `for {user}` to the new holder. */
export function handOp(r: WorkRecord, holder: Holder, now: number): WorkRecord | Refusal {
	const next = clone(r);
	next.local.holder = holder;
	const was = r.local.holder;
	if (holder.kind === "user" && next.local.for && "user" in next.local.for) next.local.for = { ...next.local.for, user: holder.user };
	log(next, { at: iso(now), what: "handed", by: tag(holder) });
	const out = land(r, next, "hand", now);
	if (isRefusal(out)) return out;
	if (!was || was.kind !== holder.kind) return refuse("holder", `a ${was?.kind ?? "free"} holder is handed only within its kind, not to a ${holder.kind}`);
	if (sameHolder(was, holder)) return refuse("holder", "the record already has this holder");
	if (r.local.reach !== undefined && holder.kind !== "session") return refuse("reach", "offered work is handed only to a session");
	return out;
}
