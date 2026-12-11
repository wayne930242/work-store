import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { OwnershipError, openStore, openStoreAsync, StepRefused } from "../src/index.js";
import { claimOp, releaseOp, reopenOp, shelveOp } from "../src/rules.js";
import { iso, plant, record, SESSION, storeDir, T0, USER } from "./helpers.js";

const ctx = (who: object) => ({ now: T0, link: () => undefined, who });

test("unshelve then claim, written once by ttt", () => {
	const dir = storeDir(), base = record({ state: "backlog" });
	plant(dir, base);
	const out = openStore(dir).transactSteps(base.uid, "ttt", [(r) => shelveOp(r, "open", T0), (r) => claimOp(r, USER, ctx({ user: "weihung" }))]);
	assert.equal(out?.local.state, "claimed");
	assert.equal(openStore(dir).get(base.uid)?.local.holder?.kind, "user");
});

test("claim then finish, and reopen then claim, by pool", () => {
	const dir = storeDir(), a = record(), b = record({ state: "done" });
	plant(dir, a);
	plant(dir, b);
	const s = openStore(dir);
	assert.equal(s.transactSteps(a.uid, "pool", [(r) => claimOp(r, SESSION, ctx({ session: SESSION.session })), (r) => releaseOp(r, { now: T0, why: "done", outcome: "done" })])?.local.state, "done");
	// reopen is ttt's on a local record, claim by session is pool's: one writer cannot do both
	assert.throws(() => s.transactSteps(b.uid, "pool", [(r) => reopenOp(r, T0), (r) => claimOp(r, SESSION, ctx({ session: SESSION.session }))]), (e: unknown) => e instanceof OwnershipError && /step 1/.test(e.message));
	assert.equal(s.transactSteps(b.uid, "ttt", [(r) => reopenOp(r, T0), (r) => claimOp(r, USER, ctx({ user: "weihung" }))])?.local.state, "claimed");
});

test("return then shelve; a refused step writes nothing and names the step", async () => {
	const dir = storeDir(), base = record({ state: "claimed", holder: USER });
	const file = plant(dir, base);
	const text = readFileSync(file, "utf8");
	const s = openStore(dir);
	assert.throws(
		() => s.transactSteps(base.uid, "ttt", [(r) => releaseOp(r, { now: T0, why: "x", outcome: "returned" }), (r) => shelveOp(r, "open", T0), (r) => shelveOp(r, "backlog", T0)]),
		(e: unknown) => e instanceof StepRefused && e.step === 2 && /step 2/.test(e.message),
	);
	assert.throws(() => s.transactSteps(base.uid, "ttt", [(r) => releaseOp(r, { now: T0, why: "x", outcome: "returned" }), (r) => claimOp(r, SESSION, ctx({ session: "x" }))]), (e: unknown) => e instanceof OwnershipError && /step 2/.test(e.message));
	assert.equal(readFileSync(file, "utf8"), text);
	const out = await openStoreAsync(dir).transactSteps(base.uid, "ttt", [(r) => releaseOp(r, { now: T0, why: "x", outcome: "returned", until: iso(T0 + 1) }), (r) => shelveOp(r, "backlog", T0)]);
	assert.equal(out?.local.state, "backlog");
});

test("a chain whose non-final step drops or releases another side's holder is refused (RV-F007)", () => {
	const dir = storeDir(), base = record({ state: "claimed", holder: SESSION });
	const file = plant(dir, base);
	const text = readFileSync(file, "utf8");
	const s = openStore(dir);
	assert.throws(
		() => s.transactSteps(base.uid, "ttt", [(r) => releaseOp(r, { now: T0, why: "b2", outcome: "dropped" }), (r) => reopenOp(r, T0), (r) => claimOp(r, USER, ctx({ user: "weihung" }))]),
		(e: unknown) => e instanceof StepRefused && e.step === 1 && e.refusal.code === "holder",
	);
	assert.equal(readFileSync(file, "utf8"), text);
	// the B2 drop as its own write stays allowed
	assert.equal(s.transactSteps(base.uid, "ttt", [(r) => releaseOp(r, { now: T0, why: "b2", outcome: "dropped" })])?.local.state, "dropped");
	// the holder's own side may release and go on in one chain
	const own = record({ state: "claimed", holder: USER });
	plant(dir, own);
	assert.equal(s.transactSteps(own.uid, "ttt", [(r) => releaseOp(r, { now: T0, why: "x", outcome: "returned" }), (r) => shelveOp(r, "backlog", T0)])?.local.state, "backlog");
});
