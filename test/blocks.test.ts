import { test } from "node:test";
import assert from "node:assert/strict";
import { blocks, claimable, claimOp, linkStateFrom, type RuleCtx } from "../src/rules.js";
import type { Tomb } from "../src/schema.js";
import { DEVICE, H, iso, MIN, record, REMOTE, SESSION, T0, USER } from "./helpers.js";

const none = () => undefined;
const ctx = (o: Partial<RuleCtx> = {}): RuleCtx => ({ now: T0, link: none, ...o });
const kinds = (r: ReturnType<typeof record>, c: RuleCtx) => blocks(r, c).map((b) => b.kind);

test("each block alone", () => {
	const dep = record();
	assert.deepEqual(kinds(record({ local: { waits: [`item:${dep.uid}`] } }), ctx({ link: linkStateFrom([dep], new Map()) })), ["after"]);
	assert.deepEqual(kinds(record({ local: { waits: ["car:817d7ebf1"] } }), ctx()), ["link"]);
	assert.deepEqual(kinds(record({ local: { waits: ["car:817d7ebf1"], reached: { "car:817d7ebf1": { state: "landed" } } } }), ctx()), []);
	assert.deepEqual(kinds(record({ local: { waits: ["car:817d7ebf1"], reached: { "car:817d7ebf1": { state: "dropped" } } } }), ctx()), ["link"]);
	assert.deepEqual(kinds(record({ local: { until: iso(T0 + 10 * MIN) } }), ctx()), ["time"]);
	assert.deepEqual(kinds(record({ local: { until: iso(T0 - 1) } }), ctx()), []);
	assert.deepEqual(kinds(record({ local: { for: { session: "s1", until: iso(T0 + H) } } }), ctx({ who: { session: "s2" } })), ["directed"]);
	assert.deepEqual(kinds(record({ local: { for: { session: "s1", until: iso(T0 + H) } } }), ctx({ who: { session: "s1" } })), []);
	assert.deepEqual(kinds(record({ local: { for: { session: "s1", until: iso(T0 - 1) } } }), ctx({ who: { session: "s2" } })), []);
	assert.deepEqual(kinds(record({ local: { every: 2 * H, due: iso(T0 + H) } }), ctx()), ["due"]);
	assert.deepEqual(kinds(record({ local: { every: 2 * H, due: iso(T0 - 1) } }), ctx()), []);
});

test("blocks combined come back in order: after, link, time, directed, due", () => {
	const dep = record();
	const r = record({ local: { waits: ["car:817d7ebf1", `item:${dep.uid}`], until: iso(T0 + H), for: { user: "weihung" }, every: 2 * H, due: iso(T0 + H) } });
	assert.deepEqual(kinds(r, ctx({ who: { session: "s" }, link: linkStateFrom([dep], new Map()) })), ["after", "link", "time", "directed", "due"]);
	assert.equal(claimable(r, ctx()), false);
});

test("item and ticket links resolve from records and tombs", () => {
	const done = record({ state: "done" }), dropped = record({ state: "dropped" }), bound = record({ state: "done", remote: REMOTE });
	const tombs = new Map<string, Tomb>([["p_aaaaaaaaab", { state: "done", ended: iso(T0), swept: iso(T0), remote: { source: "linear", target: "MP", id: "MP-1" } }]]);
	const link = linkStateFrom([done, dropped, bound], tombs);
	assert.equal(link(`item:${done.uid}`), "landed");
	assert.equal(link(`item:${dropped.uid}`), "dropped");
	assert.equal(link("item:p_aaaaaaaaab"), "landed");
	assert.equal(link("ticket:MP-6804"), "landed");
	assert.equal(link("ticket:MP-1"), "landed");
	assert.equal(link("ticket:MP-2"), undefined);
	assert.equal(link("item:p_zzzzzzzzzz"), undefined);
	assert.equal(link("car:817d7ebf1"), undefined);
	const waiter = record({ local: { waits: [`item:${done.uid}`, "ticket:MP-1", "ticket:MP-2"], reached: { "ticket:MP-2": { state: "landed" } } } });
	assert.deepEqual(kinds(waiter, ctx({ link })), []);
});

test("a for {user} blocks other users and every session and device", () => {
	const r = record({ local: { for: { user: "weihung" } } });
	assert.deepEqual(kinds(r, ctx({ who: { user: "weihung" } })), []);
	assert.deepEqual(kinds(r, ctx({ who: { user: "other" } })), ["directed"]);
	assert.deepEqual(kinds(r, ctx({ who: { session: "s" } })), ["directed"]);
	assert.deepEqual(kinds(r, ctx({ who: { device: "box2" } })), ["directed"]);
	assert.deepEqual(kinds(r, ctx()), ["directed"]);
});

test("a for {session} blocks a device unless approvedBy is given", () => {
	const r = record({ local: { for: { session: "s1", until: iso(T0 + H) } } });
	assert.deepEqual(kinds(r, ctx({ who: { device: "box2" } })), ["directed"]);
	assert.deepEqual(kinds(r, ctx({ who: { device: "box2" }, approvedBy: "s1" })), []);
	assert.equal("refused" in claimOp(r, DEVICE, ctx({ who: { device: "box2" } })), true);
	const ok = claimOp(r, DEVICE, ctx({ who: { device: "box2" } }), { approvedBy: "s1" });
	assert.equal("refused" in ok, false);
});

test("a for {user} blocks a device even with approvedBy", () => {
	const r = record({ local: { for: { user: "weihung" } } });
	assert.deepEqual(kinds(r, ctx({ who: { device: "box2" }, approvedBy: "s1" })), ["directed"]);
	const out = claimOp(r, DEVICE, ctx({ who: { device: "box2" } }), { approvedBy: "s1" });
	assert.ok("refused" in out && out.code === "blocks");
});

test("a record held by a user, session or device is not claimable; a backlog record never", () => {
	for (const h of [USER, SESSION, DEVICE]) assert.equal(claimable(record({ state: "claimed", holder: h }), ctx()), false);
	assert.equal(claimable(record({ state: "backlog" }), ctx()), false);
	assert.equal(claimable(record(), ctx()), true);
	assert.equal(claimable(record({ state: "done" }), ctx()), false);
});

test("ticket: links honour the binding's source and targets when given (RV-F006)", () => {
	const mp = record({ state: "done", remote: REMOTE });
	const gh = record({ state: "done", remote: { source: "github", target: "o/r", id: "MP-9" } });
	const tombs = new Map<string, Tomb>([["p_aaaaaaaaac", { state: "done", ended: iso(T0), swept: iso(T0), remote: { source: "linear", target: "OPS", id: "OPS-1" } }]]);
	const bound = linkStateFrom([mp, gh], tombs, { source: "linear", targets: ["MP", "QA"] });
	assert.equal(bound("ticket:MP-6804"), "landed");
	assert.equal(bound("ticket:MP-9"), undefined);
	assert.equal(bound("ticket:OPS-1"), undefined);
	const any = linkStateFrom([mp, gh], tombs);
	assert.equal(any("ticket:MP-9"), "landed");
	assert.equal(any("ticket:OPS-1"), "landed");
});

test("a reach-offered record blocks everyone but the offered sessions, and approvedBy never lifts it (0.2.1)", () => {
	const r = record({ local: { reach: "offered" } });
	const offered = ["01a253b4-aaaa"];
	assert.deepEqual(kinds(r, ctx({ who: { session: "other" }, offered })), ["reach"]);
	assert.deepEqual(kinds(r, ctx({ who: { session: "other" } })), ["reach"]);
	assert.deepEqual(kinds(r, ctx({ who: { user: "weihung" }, offered })), ["reach"]);
	assert.deepEqual(kinds(r, ctx({ who: { device: "box2" }, offered })), ["reach"]);
	assert.deepEqual(kinds(r, ctx({ who: { device: "box2" }, offered, approvedBy: "01a253b4-aaaa" })), ["reach"]);
	assert.deepEqual(kinds(r, ctx({ offered })), ["reach"]);
	assert.equal(claimable(r, ctx({ who: { session: "01a253b4-aaaa" }, offered })), true);
	const out = claimOp(r, DEVICE, ctx({ who: { device: "box2" }, offered }), { approvedBy: "01a253b4-aaaa" });
	assert.ok("refused" in out && out.code === "reach", "RV-R004 refuses a device claim of offered work first");
	assert.ok(!("refused" in claimOp(r, SESSION, ctx({ who: { session: "01a253b4-aaaa" }, offered: ["01a253b4-aaaa"] }))));
});
