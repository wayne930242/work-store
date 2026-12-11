import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openStore, openStoreAsync, StoreRefused } from "../src/index.js";
import { bindOp, blocks, claimable, claimOp, handOp, isRefusal, releaseOp, validate } from "../src/rules.js";
import type { Holder } from "../src/schema.js";
import { record, REMOTE, SESSION, storeDir, T0, USER } from "./helpers.js";

const isBad = (v: unknown) => typeof v === "object" && v !== null && "bad" in v && !("uid" in v);

test("reach cannot sit with remote, for {user} or a user holder (RV-R001)", () => {
	assert.ok(isBad(validate(record({ remote: REMOTE, local: { reach: "offered" } }))));
	assert.ok(isBad(validate(record({ local: { reach: "offered", for: { user: "weihung" } } }))));
	assert.ok(isBad(validate(record({ state: "claimed", holder: USER, local: { reach: "offered" } }))));
	assert.ok(!isBad(validate(record({ state: "claimed", holder: SESSION, local: { reach: "offered", for: { session: "s", until: new Date(T0).toISOString() } } }))));
	const dir = storeDir(), s = openStore(dir);
	s.init({ root: "/r" });
	s.setBinding({ source: "linear", targets: ["MP"] });
	assert.throws(() => s.create("pool", { local: { state: "open", title: "x", reach: "offered" }, remote: REMOTE }), StoreRefused);
	assert.throws(() => s.create("pool", { local: { state: "claimed", title: "x", reach: "offered", holder: USER } }), StoreRefused);
	const bound = s.create("sync", { local: { state: "open", title: "ticket" }, remote: REMOTE });
	assert.throws(() => s.transact(bound.uid, "pool", (r) => ((r.local.reach = "offered"), r)), StoreRefused);
	const assigned = s.create("ttt", { local: { state: "open", title: "a", for: { user: "weihung" } } });
	assert.throws(() => s.transact(assigned.uid, "pool", (r) => ((r.local.reach = "offered"), r)), StoreRefused);
	assert.equal(s.get(bound.uid)?.local.reach, undefined);
});

test("linkStates() resolves offered records for every reader, states only (RV-R002)", async () => {
	const dir = storeDir(), s = openStore(dir);
	s.init({ root: "/r" });
	const o = s.create("pool", { local: { state: "open", title: "dispatch", reach: "offered" } });
	const w = s.create("ttt", { local: { state: "open", title: "after it", waits: [`item:${o.uid}`] } });
	const ttt = () => ({ now: T0, who: { user: "weihung" }, link: s.linkStates() });
	assert.deepEqual(blocks(w, ttt()).map((b) => b.kind), ["after"]);
	s.transact(o.uid, "pool", (r) => releaseOp(r, { now: T0, why: "", outcome: "done" }) as never);
	assert.equal(claimable(w, ttt()), true);
	assert.equal(s.linkStates()(`item:${o.uid}`), "landed");
	const a = await openStoreAsync(dir).linkStates();
	assert.equal(a(`item:${o.uid}`), "landed");
	s.sweep(T0 + 30 * 86400_000);
	assert.equal(s.linkStates()(`item:${o.uid}`), "landed");
});

test("ttt and sync see a reach record as absent in transact and transactSteps (RV-R003)", () => {
	const dir = storeDir(), s = openStore(dir);
	s.init({ root: "/r" });
	const o = s.create("pool", { local: { state: "open", title: "secret", reach: "offered" } });
	const file = join(dir, "records", `${o.uid}.json`), text = readFileSync(file, "utf8");
	for (const w of ["ttt", "sync"] as const) {
		let called = false;
		assert.equal(s.transact(o.uid, w, (r) => ((called = true), r)), undefined);
		assert.equal(s.transactSteps(o.uid, w, [(r) => ((called = true), r)]), undefined);
		assert.equal(called, false);
	}
	assert.equal(readFileSync(file, "utf8"), text);
	assert.equal(s.transact(o.uid, "pool", (r) => r)?.uid, o.uid);
});

test("a reach record is claimed only by the session the ctx names, and handed only to a session (RV-R004)", () => {
	const r = record({ local: { reach: "offered" } });
	const offered = [(SESSION as { session: string }).session, "other"];
	const ctx = (session: string) => ({ now: T0, link: () => undefined, who: { session }, offered });
	const other: Holder = { kind: "session", session: "other" };
	const wrong = claimOp(r, other, ctx((SESSION as { session: string }).session));
	assert.ok(isRefusal(wrong) && wrong.code === "reach");
	assert.ok(!isRefusal(claimOp(r, SESSION, ctx((SESSION as { session: string }).session))));
	const held = record({ state: "claimed", holder: SESSION, local: { reach: "offered" } });
	const toDevice = handOp(held, { kind: "device", device: "box2", label: "B" }, T0);
	assert.ok(isRefusal(toDevice));
	assert.ok(!isRefusal(handOp(held, other, T0)));
	const bound = bindOp(r, REMOTE, { v: 1, root: "/r", key: "k", remoteKeys: [], ext: {}, prefix: "L", next: 1, binding: { source: "linear", targets: ["MP"] } }, T0);
	assert.ok(isRefusal(bound));
});
