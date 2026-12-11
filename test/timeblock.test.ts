import { test } from "node:test";
import assert from "node:assert/strict";
import {
	bindOp,
	blocks,
	claimable,
	claimOp,
	handOp,
	isRefusal,
	location,
	phase,
	releaseOp,
	reopenOp,
	shelveOp,
	step,
	TIME_BLOCK,
	untilOp,
	allowed,
	changedFields,
	validate,
	type LifeState,
	type Refusal,
	type RuleCtx,
	type TimeEvent,
	type TimeFacts,
} from "../src/rules.js";
import type { Holder, Local, Remote, StoreInfo, WorkRecord } from "../src/schema.js";
import { DAY, DEVICE, H, iso, MIN, record, REMOTE, SESSION, T0, USER } from "./helpers.js";

const NOW = T0;
const BINDING = { source: "linear" as const, targets: ["MP", "QA"] };
const infoWith = (binding: boolean): StoreInfo => ({ v: 1, root: "/r", key: "k", remoteKeys: ["MP"], ext: {}, prefix: "L", next: 1, ...(binding ? { binding: BINDING } : {}) });
const NEW_REMOTE: Remote = { source: "linear", target: "MP", id: "MP-77" };
const OFFSETS: (number | undefined)[] = [undefined, -H, 10 * MIN, 45 * MIN, 23 * H, 25 * H];
const ctxFor = (h: Holder | undefined, now = NOW): RuleCtx => ({
	now,
	link: () => undefined,
	who: h ? (h.kind === "session" ? { session: h.session } : h.kind === "user" ? { user: h.user } : { device: h.device }) : {},
});
const isBlocked = (s: LifeState) => s === "pool-blocked" || s === "ttt-blocked";
const isOpen = (s: LifeState) => s === "pool-open" || s === "ttt-open";
const ms = (t: string | undefined) => (t === undefined ? null : Date.parse(t));

/** Every starting record: state × holder kind × holder.todo × remote × until × waits. */
function records(): WorkRecord[] {
	const out: WorkRecord[] = [];
	const shapes: { state: Local["state"]; holder?: Holder }[] = [
		{ state: "backlog" },
		{ state: "open" },
		{ state: "claimed", holder: SESSION },
		{ state: "claimed", holder: { ...SESSION, todo: true } },
		{ state: "claimed", holder: USER },
		{ state: "claimed", holder: DEVICE },
		{ state: "done" },
		{ state: "dropped" },
	];
	for (const s of shapes)
		for (const remote of [undefined, REMOTE])
			for (const off of OFFSETS)
				for (const waits of [undefined, ["car:817d7ebf1"]])
					for (const reach of [undefined, "offered" as const])
					// RV-R001: reach never sits with a remote or a user holder
					if (!reach || (!remote && s.holder?.kind !== "user")) out.push(
						record({
							state: s.state,
							...(s.holder ? { holder: s.holder } : {}),
							...(remote ? { remote } : {}),
							local: { ...(off !== undefined ? { until: iso(NOW + off) } : {}), ...(waits ? { waits } : {}), ...(reach ? { reach } : {}) },
						}),
					);
	return out;
}

interface Op {
	name: string;
	event: TimeEvent;
	/** The facts as the spec reads them for this op: the carried or new until, bound after the op, the store's binding. */
	facts: (r: WorkRecord, binding: boolean) => TimeFacts;
	run: (r: WorkRecord, info: StoreInfo) => WorkRecord | Refusal;
}
const keep = (r: WorkRecord, binding: boolean, extra: Partial<TimeFacts> = {}): TimeFacts => ({ now: NOW, until: ms(r.local.until), bound: !!r.remote, binding, ...extra });
function ops(): Op[] {
	const out: Op[] = [];
	for (const h of [SESSION, USER, DEVICE]) out.push({ name: `claim as ${h.kind}`, event: "claim", facts: (r, b) => keep(r, b), run: (r) => claimOp(r, h, ctxFor(h)) });
	for (const outcome of ["returned", "done", "dropped"] as const)
		for (const carried of [undefined, null, -H, 10 * MIN, 25 * H] as const) {
			const until = carried === undefined ? undefined : carried === null ? null : iso(NOW + carried);
			out.push({
				name: `release ${outcome} until ${String(carried)}`,
				event: outcome === "returned" ? "return" : "end",
				facts: (r, b) => keep(r, b, outcome === "returned" && until !== undefined ? { until: until === null ? null : Date.parse(until) } : {}),
				run: (r) => releaseOp(r, { now: NOW, why: "walk", outcome, ...(until !== undefined ? { until } : {}) }),
			});
		}
	for (const t of [null, -H, 45 * MIN, 25 * H] as const) {
		const until = t === null ? null : iso(NOW + t);
		const future = t !== null && t > 0;
		out.push({ name: `until ${String(t)}`, event: future ? "park" : "unpark", facts: (r, b) => keep(r, b, { until: until === null ? null : Date.parse(until) }), run: (r) => untilOp(r, until, NOW) });
	}
	out.push({ name: "bind", event: "bind", facts: (r, b) => keep(r, b, { bound: true }), run: (r, info) => bindOp(r, NEW_REMOTE, info, NOW) });
	out.push({ name: "shelve", event: "shelve", facts: (r, b) => keep(r, b), run: (r) => shelveOp(r, "backlog", NOW) });
	out.push({ name: "unshelve", event: "unshelve", facts: (r, b) => keep(r, b), run: (r) => shelveOp(r, "open", NOW) });
	out.push({ name: "reopen", event: "reopen", facts: (r, b) => keep(r, b), run: (r) => reopenOp(r, NOW) });
	const sameKind = (h: Holder | undefined): Holder =>
		h?.kind === "user" ? { kind: "user", user: "alice" } : h?.kind === "device" ? { kind: "device", device: "box9", label: "Box 9" } : { kind: "session", session: "01ffffff-ffff" };
	const otherKind = (h: Holder | undefined): Holder => (h?.kind === "user" ? SESSION : USER);
	out.push({ name: "hand within the kind", event: "hand", facts: (r, b) => keep(r, b), run: (r) => handOp(r, sameKind(r.local.holder), NOW) });
	out.push({ name: "hand to another kind", event: "hand", facts: (r, b) => keep(r, b), run: (r) => handOp(r, otherKind(r.local.holder), NOW) });
	return out;
}

/** The four properties, on one record. */
function properties(r: WorkRecord, where: string) {
	const p = phase(r, NOW);
	for (const h of [SESSION, USER, DEVICE, undefined]) {
		const c = ctxFor(h);
		if (claimable(r, c)) {
			assert.deepEqual(blocks(r, c), [], `1 ${where}`);
			assert.ok(isOpen(p), `1 ${where}: claimable in ${p}`);
		}
		if (isBlocked(p)) assert.equal(claimable(r, c), false, `1 ${where}`);
	}
	if (p === "claimed") for (const h of [SESSION, USER, DEVICE]) assert.ok(isRefusal(claimOp(r, h, ctxFor(h))), `2 ${where}`);
	// 0.2.1: a reach-offered record is never claimable by a person or device, nor by a session outside ctx.offered
	if (r.local.reach) {
		for (const h of [USER, DEVICE, SESSION]) assert.equal(claimable(r, ctxFor(h)), false, `reach ${where}`);
		const offered = { ...ctxFor(SESSION), offered: ["01a253b4-aaaa"] };
		const rest = blocks(r, offered).filter((b) => b.kind === "reach");
		assert.deepEqual(rest, [], `reach lifted for the offered session ${where}`);
	}
	if (isBlocked(p)) {
		const later = (ms(r.local.until) as number) + 1;
		const rest = blocks(r, ctxFor(undefined)).filter((b) => b.kind !== "time");
		if (!rest.length) assert.equal(claimable(r, ctxFor(undefined, later)), true, `3 ${where}`);
	}
	assert.equal(location(p, !!r.remote) === undefined, p === "ended", `4 ${where}`);
}
/** The clock: arrive only from *-blocked, landing on step's *-open; every other phase unchanged. */
function clock(r: WorkRecord, where: string) {
	const until = ms(r.local.until);
	if (until === null) return;
	const later = Math.max(until, NOW) + 1;
	const before = phase(r, NOW), after = phase(r, later);
	if (isBlocked(before)) assert.equal(after, step(before, "arrive", { now: later, until }), `clock ${where}`);
	else assert.equal(after, before, `clock ${where}`);
}

test("the exhaustive walk: every op agrees with step, and the four properties hold on every record reached", () => {
	let applied = 0, landed = 0;
	for (const binding of [false, true]) {
		const info = infoWith(binding);
		for (const r of records()) {
			const where0 = `${r.local.state}/${r.local.holder?.kind ?? "-"}/${r.remote ? "bound" : "local"}/${r.local.until ?? "-"}/${binding}`;
			properties(r, where0);
			clock(r, where0);
			for (const op of ops()) {
				applied++;
				const where = `${op.name} on ${where0}`;
				const expected = step(phase(r, NOW), op.event, op.facts(r, binding));
				const out = op.run(r, info);
				if (isRefusal(expected)) {
					assert.ok(isRefusal(out), `${where}: step refuses (${expected.reason}) but the op did not`);
					continue;
				}
				if (isRefusal(out)) {
					assert.notEqual(out.code, "transition", `${where}: step allows ${expected} but the op refused on the phase: ${out.reason}`);
					continue;
				}
				landed++;
				const got = phase(out, NOW);
				assert.equal(got, expected, where);
				assert.ok(TIME_BLOCK.some((t) => t.event === op.event && t.from.includes(phase(r, NOW)) && t.to.includes(got)), `${where}: unlisted`);
				assert.equal(validate(out), out, `${where}: invalid record`);
				properties(out, where);
				clock(out, where);
				// RV-F006: ending an unheld open or backlog record done is pool's, and ttt's when no remote is bound
				if (op.event === "end" && !r.local.holder && out.local.state === "done") {
					const writers = (["pool", "ttt"] as const).filter((w) => changedFields(r, out).every((f) => allowed(w, r, out).has(f)));
					// 0.2.1: on a reach-offered record ttt writes nothing
					assert.deepEqual(writers, r.remote || r.local.reach ? ["pool"] : ["pool", "ttt"], `${where}: who may end it done`);
				}
			}
		}
	}
	assert.ok(applied > 15000, `applied ${applied}`);
	assert.ok(landed > 1000, `landed ${landed}`);
});

test("the todo rows through step, with their facts", () => {
	const at = (off: number) => NOW + off;
	assert.equal(step("todo-blocked", "arrive", { now: NOW, until: at(-1) }), "todo-ready");
	assert.ok(isRefusal(step("todo-blocked", "arrive", { now: NOW, until: at(H) })));
	assert.equal(step("todo-blocked", "move", { now: NOW, until: at(25 * H), binding: false }), "pool-blocked", "row 2b, not row 3");
	assert.equal(step("todo-blocked", "move", { now: NOW, until: at(25 * H), binding: true }), "ttt-blocked", "row 3");
	assert.equal(step("todo-blocked", "move", { now: NOW, until: at(45 * MIN), binding: true }), "pool-blocked", "row 2");
	assert.equal(step("todo-blocked", "move", { now: NOW, until: at(10 * MIN), binding: true, byHand: true }), "pool-blocked", "row 2 by hand");
	assert.ok(isRefusal(step("todo-blocked", "move", { now: NOW, until: at(10 * MIN), binding: true })), "sb offers only past 30 min");
	assert.ok(isRefusal(step("todo-blocked", "move", { now: NOW, until: at(-1), binding: true })));
	assert.equal(step("todo-ready", "move", { now: NOW }), "pool-open", "row 9");
	assert.equal(location("todo-blocked"), "todo");
	assert.equal(location("claimed"), "todo");
	assert.equal(location("backlog"), "pool");
	assert.equal(location("backlog", true), "ttt");
	assert.equal(location("ended"), undefined);
});

test("a pair not in TIME_BLOCK is refused by step, and the op that would make it is refused", () => {
	assert.ok(isRefusal(step("backlog", "claim", { now: NOW })));
	assert.ok(isRefusal(step("ended", "claim", { now: NOW })));
	assert.ok(isRefusal(step("pool-blocked", "claim", { now: NOW })));
	assert.ok(isRefusal(step("todo-ready", "bind", { now: NOW })));
	const backlog = record({ state: "backlog" });
	const out = claimOp(backlog, SESSION, ctxFor(SESSION));
	assert.ok(isRefusal(out) && out.code === "transition");
	const blocked = record({ local: { until: iso(NOW + H) } });
	const c = claimOp(blocked, SESSION, ctxFor(SESSION));
	assert.ok(isRefusal(c) && c.code === "transition");
});

test("rows 20, 16 and 19", () => {
	const heldR = record({ state: "claimed", holder: SESSION });
	const parked = untilOp(heldR, iso(NOW + DAY), NOW);
	assert.ok(!isRefusal(parked) && phase(parked, NOW) === "claimed", "row 20");
	const blocked = record({ local: { until: iso(NOW + H) } });
	const shelved = shelveOp(blocked, "backlog", NOW);
	assert.ok(!isRefusal(shelved) && shelved.local.state === "backlog", "row 16");
	const done = record({ state: "done", local: { until: iso(NOW + H) } });
	const reopened = reopenOp(done, NOW);
	assert.ok(!isRefusal(reopened) && phase(reopened, NOW) === "pool-blocked", "row 19");
	const doneBound = record({ state: "dropped", remote: REMOTE, local: { until: iso(NOW + H) } });
	const r2 = reopenOp(doneBound, NOW);
	assert.ok(!isRefusal(r2) && phase(r2, NOW) === "ttt-blocked", "row 19 bound");
});

test("untilOp re-parks a blocked record, clears a stale until on an open one, and edits a backlog record's until (RV-F002)", () => {
	for (const remote of [undefined, REMOTE]) {
		const fam = remote ? "ttt" : "pool";
		const blocked = record({ ...(remote ? { remote } : {}), local: { until: iso(NOW + 2 * H) } });
		for (const t of [NOW + H, NOW + 5 * H]) {
			const out = untilOp(blocked, iso(t), NOW);
			assert.ok(!isRefusal(out) && phase(out, NOW) === `${fam}-blocked` && out.local.until === iso(t));
		}
		const stale = record({ ...(remote ? { remote } : {}), local: { until: iso(NOW - H) } });
		for (const u of [null, iso(NOW - 2 * H)]) {
			const out = untilOp(stale, u, NOW);
			assert.ok(!isRefusal(out) && phase(out, NOW) === `${fam}-open`);
		}
		assert.equal(step(`${fam}-blocked`, "park", { now: NOW, until: NOW + H }), `${fam}-blocked`);
		assert.equal(step(`${fam}-open`, "unpark", { now: NOW, until: null }), `${fam}-open`);
		assert.ok(isRefusal(step(`${fam}-blocked`, "park", { now: NOW, until: NOW - 1 })));
	}
	const backlog = record({ state: "backlog" });
	for (const u of [iso(NOW + H), null, iso(NOW - H)]) {
		const out = untilOp(backlog, u, NOW);
		assert.ok(!isRefusal(out) && phase(out, NOW) === "backlog");
	}
});
