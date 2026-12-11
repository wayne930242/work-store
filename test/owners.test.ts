import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { OwnershipError, openStore, StoreRefused } from "../src/index.js";
import type { Holder, Local, WorkRecord, Writer } from "../src/schema.js";
import { DEVICE, iso, plant, record, REMOTE, SESSION, storeDir, T0, USER } from "./helpers.js";

type Change = (r: WorkRecord) => WorkRecord | void;
/** Runs one transact on a planted record: "ok", or "refused" with the file left byte-equal. */
function attempt(base: WorkRecord, writer: Writer, change: Change): "ok" | "refused" {
	const dir = storeDir();
	const file = plant(dir, base);
	const text = readFileSync(file, "utf8");
	try {
		const out = openStore(dir).transact(base.uid, writer, (r) => (change(r) as WorkRecord | undefined) ?? r);
		// A reach record reads as absent to ttt and sync (RV-R003): nothing is written.
		if (out === undefined) {
			assert.equal(readFileSync(file, "utf8"), text);
			return "refused";
		}
		return "ok";
	} catch (e) {
		if (!(e instanceof OwnershipError || e instanceof StoreRefused)) throw e;
		assert.equal(readFileSync(file, "utf8"), text, "a refused write leaves the file unchanged");
		return "refused";
	}
}
const held = (h: Holder, extra: Partial<Local> = {}) => record({ state: "claimed", holder: h, local: extra });
const set = (patch: Partial<Local>): Change => (r) => void Object.assign(r.local, patch);
const unset = (...ks: (keyof Local)[]): Change => (r) => void ks.forEach((k) => delete r.local[k]);
const both = (...cs: Change[]): Change => (r) => void cs.forEach((c) => c(r));
const W: Writer[] = ["pool", "mirror", "watch", "ttt", "sync"];
/** Every writer: those in `ok` succeed, the rest are refused. */
function only(name: string, base: () => WorkRecord, change: Change, ok: Writer[]) {
	for (const w of W) assert.equal(attempt(base(), w, change), ok.includes(w) ? "ok" : "refused", `${name}: ${w}`);
}

test("v, uid, alias, aliases, created and by are the store's; an in-place change by fn is refused", () => {
	only("uid in place", record, (r) => void (r.uid = "p_zzzzzzzzzz"), []);
	only("created in place", record, (r) => void (r.created = iso(T0 + 1)), []);
	only("alias", record, (r) => void (r.alias = "L-999"), []);
	only("aliases", record, (r) => void r.aliases.push("GAM-1"), []);
	only("by", record, (r) => void (r.by = { user: "x" }), []);
});

test("title, body, check, points, priority, cwd by state and holder", () => {
	only("open", () => record(), set({ title: "new" }), ["pool", "ttt"]);
	only("backlog", () => record({ state: "backlog" }), set({ points: 3 }), ["pool", "ttt"]);
	only("session-held", () => held(SESSION), set({ check: "npm t" }), ["pool"]);
	only("device-held", () => held(DEVICE), set({ cwd: "/x" }), ["pool"]);
	only("user-held", () => held(USER), set({ priority: "high" }), ["ttt"]);
	only("done", () => record({ state: "done" }), set({ body: "b" }), []);
	only("dropped", () => record({ state: "dropped" }), set({ title: "t" }), []);
});

test("claim of an open record: pool for a session or device holder, ttt for a user holder", () => {
	only("claim session", record, set({ state: "claimed", holder: SESSION }), ["pool"]);
	only("claim device", record, set({ state: "claimed", holder: DEVICE }), ["pool"]);
	only("claim user", record, set({ state: "claimed", holder: USER }), ["ttt"]);
	only("claim of backlog", () => record({ state: "backlog" }), set({ state: "claimed", holder: SESSION }), []);
});

test("return and finish by the holder's side", () => {
	only("return session", () => held(SESSION), both(set({ state: "open" }), unset("holder")), ["pool"]);
	only("return device", () => held(DEVICE), both(set({ state: "open" }), unset("holder")), ["pool"]);
	only("return user", () => held(USER), both(set({ state: "open" }), unset("holder")), ["ttt"]);
	only("finish session", () => held(SESSION), both(set({ state: "done", ended: iso(T0) }), unset("holder")), ["pool"]);
	only("finish user", () => held(USER), both(set({ state: "done", ended: iso(T0) }), unset("holder")), ["ttt"]);
	// RV-F006 ruling: whoever may drop an unheld record may also end it done (pool; ttt only without a remote)
	only("done of an open local record", () => record(), set({ state: "done", ended: iso(T0) }), ["pool", "ttt"]);
	only("done of a backlog local record", () => record({ state: "backlog" }), set({ state: "done", ended: iso(T0) }), ["pool", "ttt"]);
});

test("drop: pool on any record not ended; ttt on open, backlog, user-, session- and device-held records (B2, widened 12/11)", () => {
	const drop = both(set({ state: "dropped", ended: iso(T0) }), unset("holder"));
	only("drop open", () => record(), drop, ["pool", "ttt"]);
	only("drop backlog", () => record({ state: "backlog" }), drop, ["pool", "ttt"]);
	only("drop user-held", () => held(USER), drop, ["pool", "ttt"]);
	only("drop session-held", () => held(SESSION), drop, ["pool", "ttt"]);
	only("drop device-held", () => held(DEVICE), drop, ["pool", "ttt"]);
	only("drop bound open", () => record({ remote: REMOTE }), drop, ["pool", "ttt", "sync"]);
	only("drop of a done record", () => record({ state: "done" }), set({ state: "dropped" }), []);
});

test("shelve and reopen by ttt; sync ends and reopens bound records", () => {
	only("shelve", () => record(), set({ state: "backlog" }), ["ttt"]);
	only("unshelve", () => record({ state: "backlog" }), set({ state: "open" }), ["ttt"]);
	only("reopen local", () => record({ state: "done" }), both(set({ state: "open" }), unset("ended")), ["ttt"]);
	only("reopen bound", () => record({ state: "dropped", remote: REMOTE }), both(set({ state: "open" }), unset("ended")), ["sync"]);
	only("finish of an unbound held record", () => held(SESSION), both(set({ state: "done", ended: iso(T0) }), unset("holder")), ["pool"]);
	only("remote close bound", () => record({ state: "claimed", holder: SESSION, remote: REMOTE }), both(set({ state: "done", ended: iso(T0) }), unset("holder")), ["pool", "sync"]);
	only("remote close bound open", () => record({ remote: REMOTE }), set({ state: "done", ended: iso(T0) }), ["pool", "sync"]);
});

test("waits and until by state and holder", () => {
	const waits = set({ waits: ["car:817d7ebf1"], until: iso(T0 + 3600_000) });
	only("open", () => record(), waits, ["pool", "ttt"]);
	only("backlog", () => record({ state: "backlog" }), waits, ["pool", "ttt"]);
	only("session-held: mirror only", () => held(SESSION), waits, ["mirror"]);
	only("user-held", () => held(USER), waits, ["ttt"]);
	only("device-held", () => held(DEVICE), waits, ["pool"]);
	only("done", () => record({ state: "done" }), waits, []);
	only("pool writes waits in the write that clears a session holder", () => held(SESSION), both(set({ state: "open", waits: ["item:p_aaaaaaaaaa"] }), unset("holder")), ["pool"]);
});

test("reached is watch's; for by kind; every, due, cars, trains and holder.todo are pool's", () => {
	only("reached", () => record(), set({ reached: { "car:817d7ebf1": { state: "landed", at: iso(T0) } } }), ["watch"]);
	only("for session", () => record(), set({ for: { session: "s1", until: iso(T0) } }), ["pool"]);
	only("for user on open", () => record(), set({ for: { user: "weihung" } }), ["ttt"]);
	only("unassign user on backlog", () => record({ state: "backlog", local: { for: { user: "weihung" } } }), unset("for"), ["ttt"]);
	only("for user on a held record", () => held(USER), set({ for: { user: "weihung" } }), []);
	only("every and due", () => record(), set({ every: 7200_000, due: iso(T0) }), ["pool"]);
	only("cars and trains", () => record(), set({ cars: ["817d7ebf1"], trains: ["2026-12-09-a"] }), ["pool"]);
	only("holder.todo", () => held(SESSION), (r) => void ((r.local.holder as { todo?: boolean }).todo = true), ["pool"]);
});

test("notes by any writer, appending only; a log trimmed from the head is accepted", () => {
	only("note append", () => record({ local: { notes: [{ at: iso(T0), text: "a" }] } }), (r) => void r.local.notes!.push({ at: iso(T0), text: "b" }), W);
	only("note rewrite", () => record({ local: { notes: [{ at: iso(T0), text: "a" }] } }), set({ notes: [{ at: iso(T0), text: "z" }] }), []);
	const log = Array.from({ length: 20 }, (_, i) => ({ at: iso(T0 + i), what: `w${i}` }));
	only("log trimmed head", () => record({ local: { log } }), (r) => void (r.local.log = [...r.local.log!.slice(1), { at: iso(T0 + 99), what: "next" }]), W);
	only("log rewrite", () => record({ local: { log } }), (r) => void (r.local.log = [{ at: iso(T0), what: "forged" }]), []);
	const dir = storeDir(), base = record({ local: { log } });
	plant(dir, base);
	const out = openStore(dir).transact(base.uid, "ttt", (r) => (r.local.log!.push({ at: iso(T0 + 50), what: "x" }), r));
	assert.equal(out?.local.log?.length, 20);
	assert.equal(out?.local.log?.at(-1)?.what, "x");
});

test("remote is sync's: binds and refreshes, never unbinds or rebinds", () => {
	only("bind", () => record(), (r) => void (r.remote = REMOTE), ["sync"]);
	only("refresh", () => record({ remote: REMOTE }), (r) => void (r.remote = { ...REMOTE, cache: { status: "Done" } }), ["sync"]);
	only("unbind", () => record({ remote: REMOTE }), (r) => void delete r.remote, []);
	only("rebind", () => record({ remote: REMOTE }), (r) => void (r.remote = { ...REMOTE, id: "MP-1" }), []);
});

test("ext.sb by pool, mirror and watch; ext.ttt by ttt and sync; any other namespace by none", () => {
	only("ext.sb", () => record(), (r) => void (r.ext = { sb: { task: { graph: "g" } } }), ["pool", "mirror", "watch"]);
	only("ext.ttt", () => record(), (r) => void (r.ext = { ttt: { status: "In Review" } }), ["ttt", "sync"]);
	only("ext.foo", () => record(), (r) => void (r.ext = { foo: {} }), []);
});

test("unknown fields in local, a top-level unknown and ext.foo keep identical text across a write by every writer", () => {
	const extra = { zzz: { deep: [1, "x", { k: null }] }, "ünï": "ç" };
	for (const w of W) {
		const dir = storeDir();
		const base = record({ local: { ...extra, notes: [] } as Partial<Local>, extra: { top: { a: [1, 2] }, ext: { foo: { keep: { me: true } }, sb: { task: { evidence: [1] } }, ttt: { labels: ["a"] } } } });
		const file = plant(dir, base);
		const before = JSON.parse(readFileSync(file, "utf8"));
		openStore(dir).transact(base.uid, w, (r) => (r.local.notes!.push({ at: iso(T0), text: w }), r));
		const after = JSON.parse(readFileSync(file, "utf8"));
		for (const pick of [(x: any) => x.local.zzz, (x: any) => x.local["ünï"], (x: any) => x.top, (x: any) => x.ext.foo, (x: any) => x.ext.sb, (x: any) => x.ext.ttt])
			assert.equal(JSON.stringify(pick(after)), JSON.stringify(pick(before)), w);
		assert.equal(after.local.notes.length, 1);
	}
});

test("local.reach: pool sets it on an open record; ttt and sync write nothing on a reach-offered record (0.2.1)", () => {
	only("set reach on open", () => record(), set({ reach: "offered" }), ["pool"]);
	only("set reach on a held record", () => held(SESSION), set({ reach: "offered" }), []);
	only("remove reach", () => record({ local: { reach: "offered" } }), unset("reach"), []);
	const offered = (o: Parameters<typeof record>[0] = {}) => () => record({ ...o, local: { reach: "offered", ...o.local } });
	only("title", offered(), set({ title: "t2" }), ["pool"]);
	only("for user", offered(), set({ for: { user: "weihung" } }), []);
	only("shelve", offered(), set({ state: "backlog" }), []);
	const drop = both(set({ state: "dropped", ended: iso(T0) }), unset("holder"));
	only("drop open", offered(), drop, ["pool"]);
	only("drop session-held (B2 refused, A3)", offered({ state: "claimed", holder: SESSION }), drop, ["pool"]);
	only("note", offered(), (r) => void (r.local.notes = [{ at: iso(T0), text: "n" }]), ["pool", "mirror", "watch"]);
	only("claim as user", offered(), set({ state: "claimed", holder: USER }), []);
	only("claim as session", offered(), set({ state: "claimed", holder: SESSION }), ["pool"]);
});
