import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openStore } from "../src/index.js";
import { blocks, isRefusal, linkStateFrom, releaseOp, reopenOp } from "../src/rules.js";
import { acquire, release } from "../src/lock.js";
import type { WorkRecord } from "../src/schema.js";
import { DAY, iso, plant, record, REMOTE, storeDir, T0 } from "./helpers.js";

const NOW = T0 + 30 * DAY;
const endedAgo = (ms: number, o: Parameters<typeof record>[0] = {}) => record({ state: "done", ...o, local: { ended: iso(NOW - ms), ...o.local } });
const kinds = (s: ReturnType<typeof openStore>, uid: string) => {
	const { records } = s.list();
	const r = records.find((x) => x.uid === uid)!;
	return blocks(r, { now: NOW, link: linkStateFrom(records, s.tombs()) }).map((b) => b.kind);
};

test("the sweep archives local-only records 7 days ended, removes remote-bound ones, keeps younger ones", () => {
	const dir = storeDir(), s = openStore(dir);
	s.init({ root: "/r" });
	const old = endedAgo(7 * DAY + 1, { alias: "L-1" }), bound = endedAgo(7 * DAY + 1, { remote: REMOTE, alias: "L-2" }), young = endedAgo(7 * DAY - 1, { alias: "L-3" });
	const dropped = record({ state: "dropped", alias: "L-4", local: { ended: iso(NOW - 8 * DAY) } });
	for (const r of [old, bound, young, dropped]) plant(dir, r);
	const waiter = record({ alias: "L-5", local: { waits: [`item:${old.uid}`, `item:${bound.uid}`, `item:${dropped.uid}`] } });
	plant(dir, waiter);
	const out = s.sweep(NOW);
	assert.deepEqual(out.archived.sort(), [old.uid, dropped.uid].sort());
	assert.deepEqual(out.removed, [bound.uid]);
	assert.ok(existsSync(join(dir, "archive", `${old.uid}.json`)));
	assert.ok(!existsSync(join(dir, "records", `${old.uid}.json`)));
	assert.ok(!existsSync(join(dir, "records", `${bound.uid}.json`)) && !existsSync(join(dir, "archive", `${bound.uid}.json`)));
	assert.ok(existsSync(join(dir, "records", `${young.uid}.json`)));
	// archived aliases still resolve
	assert.equal(s.get("L-1", { archived: true })?.uid, old.uid);
	assert.equal(s.get("L-1"), undefined);
	assert.equal(s.get(old.uid, { archived: true })?.uid, old.uid);
	// the waiter stays reached on done, and dropped stays dropped (a block, as it was before the sweep)
	const tombs = s.tombs();
	assert.equal(tombs.get(old.uid)?.state, "done");
	assert.deepEqual(tombs.get(bound.uid)?.remote, { source: "linear", target: "MP", id: "MP-6804" });
	assert.deepEqual(kinds(s, waiter.uid), ["after"]);
	const link = linkStateFrom(s.list().records, s.tombs());
	assert.equal(link(`item:${old.uid}`), "landed");
	assert.equal(link(`item:${bound.uid}`), "landed");
	assert.equal(link("ticket:MP-6804"), "landed");
	assert.equal(link(`item:${dropped.uid}`), "dropped");
});

test("a record waiting on an archived or removed record stays unblocked", () => {
	const dir = storeDir(), s = openStore(dir);
	s.init({ root: "/r" });
	const a = endedAgo(8 * DAY), b = endedAgo(8 * DAY, { remote: REMOTE });
	const waiter = record({ local: { waits: [`item:${a.uid}`, `item:${b.uid}`, "ticket:MP-6804"] } });
	for (const r of [a, b, waiter]) plant(dir, r);
	assert.deepEqual(kinds(s, waiter.uid), []);
	s.sweep(NOW);
	assert.deepEqual(kinds(s, waiter.uid), []);
	s.sweep(NOW + DAY);
	assert.deepEqual(kinds(s, waiter.uid), []);
});

test("a tomb nobody waits on is pruned, and so is one swept 90 days ago", () => {
	const dir = storeDir(), s = openStore(dir);
	s.init({ root: "/r" });
	const lonely = endedAgo(8 * DAY), awaited = endedAgo(8 * DAY);
	plant(dir, lonely);
	plant(dir, awaited);
	plant(dir, record({ local: { waits: [`item:${awaited.uid}`] } }));
	s.sweep(NOW);
	assert.equal(s.tombs().has(lonely.uid), false);
	assert.equal(s.tombs().has(awaited.uid), true);
	s.sweep(NOW + 90 * DAY - 1);
	assert.equal(s.tombs().has(awaited.uid), true);
	s.sweep(NOW + 90 * DAY);
	assert.equal(s.tombs().has(awaited.uid), false);
});

test("a reopened archived record loses its tomb, and its waiters count it open again", () => {
	const dir = storeDir(), s = openStore(dir);
	s.init({ root: "/r" });
	const a = endedAgo(8 * DAY);
	const waiter = record({ local: { waits: [`item:${a.uid}`] } });
	plant(dir, a);
	plant(dir, waiter);
	s.sweep(NOW);
	assert.ok(s.tombs().has(a.uid));
	assert.deepEqual(kinds(s, waiter.uid), []);
	const out = s.transact(a.uid, "ttt", (r) => {
		const next = reopenOp(r, NOW);
		assert.ok(!isRefusal(next));
		return next;
	});
	assert.equal(out?.local.state, "open");
	assert.equal(s.tombs().has(a.uid), false);
	assert.ok(existsSync(join(dir, "records", `${a.uid}.json`)) && !existsSync(join(dir, "archive", `${a.uid}.json`)));
	assert.deepEqual(kinds(s, waiter.uid), ["after"]);
});

test("tombs() re-reads tombs.json only after its mtime changes", () => {
	const dir = storeDir(), s = openStore(dir);
	s.init({ root: "/r" });
	const file = join(dir, "tombs.json");
	const t = (state: string) => JSON.stringify({ p_aaaaaaaaaa: { state, ended: iso(T0), swept: iso(T0) } });
	writeFileSync(file, t("done"));
	assert.equal(s.tombs().get("p_aaaaaaaaaa")?.state, "done");
	// Restore the whole-millisecond mtime the cache stamps: `stat().mtime` rounds, and a rounded Date can land on the next millisecond.
	const { atime, mtimeMs } = statSync(file);
	const mtime = new Date(Math.trunc(mtimeMs));
	writeFileSync(file, t("dxne"));
	utimesSync(file, atime, mtime);
	assert.equal(readFileSync(file, "utf8").length, t("done").length);
	assert.equal(s.tombs().get("p_aaaaaaaaaa")?.state, "done", "same mtime: the cached map");
	utimesSync(file, atime, new Date(mtime.getTime() + 5000));
	assert.equal(s.tombs().get("p_aaaaaaaaaa")?.state, "dxne", "new mtime: read again");
});

test("a reopen while the store lock is held, then a drop: the re-sweep's tomb says dropped (RV-F001)", () => {
	const dir = storeDir(), s = openStore(dir);
	s.init({ root: "/r" });
	const a = endedAgo(8 * DAY);
	const waiter = record({ local: { waits: [`item:${a.uid}`] } });
	plant(dir, a);
	plant(dir, waiter);
	s.sweep(NOW);
	const lock = join(dir, "locks", "_store.lock");
	const token = acquire(lock, { waitMs: 0, host: "elsewhere" });
	s.transact(a.uid, "ttt", (r) => reopenOp(r, NOW) as WorkRecord);
	release(lock, token);
	assert.equal(s.tombs().get(a.uid)?.state, "done", "the busy store lock kept the old tomb");
	s.sweep(NOW);
	assert.equal(s.tombs().has(a.uid), false, "a tomb of a live, not-ended record is pruned");
	s.transact(a.uid, "ttt", (r) => releaseOp(r, { now: NOW, why: "x", outcome: "dropped" }) as WorkRecord);
	s.sweep(NOW + 8 * DAY);
	assert.equal(s.tombs().get(a.uid)?.state, "dropped");
	assert.deepEqual(kinds(s, waiter.uid), ["after"]);
});

test("a stale tomb is rewritten from the current record when the sweep picks it (RV-F001)", () => {
	const dir = storeDir(), s = openStore(dir);
	s.init({ root: "/r" });
	const a = record({ state: "dropped", local: { ended: iso(NOW - 8 * DAY) } });
	plant(dir, a);
	plant(dir, record({ local: { waits: [`item:${a.uid}`] } }));
	writeFileSync(join(dir, "tombs.json"), JSON.stringify({ [a.uid]: { state: "done", ended: iso(T0), swept: iso(NOW - DAY) } }));
	s.sweep(NOW);
	assert.equal(s.tombs().get(a.uid)?.state, "dropped");
});

test("a corrupt tombs.json is reported, and the sweep writes no tombs and moves nothing (RV-F008)", () => {
	const dir = storeDir(), s = openStore(dir);
	s.init({ root: "/r" });
	const a = endedAgo(8 * DAY);
	plant(dir, a);
	const file = join(dir, "tombs.json");
	writeFileSync(file, "{broken");
	assert.equal(s.tombs().size, 0);
	assert.ok(s.list().bad.some((b) => b.file === file));
	assert.deepEqual(s.sweep(NOW), { archived: [], removed: [] });
	assert.equal(readFileSync(file, "utf8"), "{broken");
	assert.ok(existsSync(join(dir, "records", `${a.uid}.json`)));
});
