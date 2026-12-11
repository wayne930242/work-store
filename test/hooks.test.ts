import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { openStore, openStoreAsync, StoreBusy } from "../src/index.js";
import { readOwner } from "../src/lock.js";
import { storeDir } from "./helpers.js";

test("create's before runs under the new record's lock, right before the record is linked", () => {
	const dir = storeDir(), s = openStore(dir);
	s.init({ root: "/r" });
	let seen: string | undefined;
	const r = s.create("pool", { local: { state: "open", title: "a" } }, {
		before: (uid) => {
			seen = uid;
			assert.ok(readOwner(join(dir, "locks", `${uid}.lock`)), "the record lock is held");
			assert.equal(existsSync(join(dir, "records", `${uid}.json`)), false);
			assert.throws(() => s.transact(uid, "pool", (x) => x), StoreBusy);
		},
	});
	assert.equal(seen, r.uid);
	assert.equal(existsSync(join(dir, "locks", `${r.uid}.lock`)), false);
});

test("a before that throws leaves no record", () => {
	const dir = storeDir(), s = openStore(dir);
	s.init({ root: "/r" });
	assert.throws(() => s.create("pool", { uid: "p_aaaaaaaaaa", local: { state: "open", title: "a" } }, { before: () => { throw new Error("sidecar"); } }), /sidecar/);
	assert.equal(s.get("p_aaaaaaaaaa"), undefined);
});

test("exclusive holds the store lock and lets the store's own calls nest", async () => {
	const dir = storeDir(), s = openStore(dir);
	s.init({ root: "/r" });
	const out = s.exclusive(() => {
		assert.ok(readOwner(join(dir, "locks", "_store.lock")));
		assert.throws(() => openStore(dir).setPrefix("Q"), StoreBusy);
		s.setPrefix("QA");
		return 7;
	});
	assert.equal(out, 7);
	assert.equal(s.info()?.prefix, "QA");
	const a = openStoreAsync(dir);
	assert.equal(await a.exclusive(() => "x"), "x");
	const r = await a.create("pool", { local: { state: "open", title: "b" } }, { before: () => undefined });
	assert.equal(r.alias, "QA-1");
});

test("NewRecord.updated is kept when given, now otherwise", () => {
	const dir = storeDir(), s = openStore(dir);
	s.init({ root: "/r" });
	const old = s.create("ttt", { created: "2026-12-01T00:00:00.000Z", updated: "2026-12-05T06:47:00.000Z", local: { state: "open", title: "a" } });
	assert.equal(old.updated, "2026-12-05T06:47:00.000Z");
	assert.equal(JSON.parse(readFileSync(join(dir, "records", `${old.uid}.json`), "utf8")).updated, "2026-12-05T06:47:00.000Z");
	const now = s.create("ttt", { local: { state: "open", title: "b" } });
	assert.ok(Date.now() - Date.parse(now.updated) < 60_000);
	assert.throws(() => s.create("ttt", { updated: "nope", local: { state: "open", title: "c" } }));
});
