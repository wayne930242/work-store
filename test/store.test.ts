import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openStore, openStoreAsync, StoreBusy, StoreRefused } from "../src/index.js";
import { acquire, release } from "../src/lock.js";
import { storeDir, uid } from "./helpers.js";

const entry = new URL("../src/index.js", import.meta.url).href;
/** A real child process that creates `count` records in the store. */
function creator(dir: string, count: number, waitMs: number): Promise<number> {
	const code = `import { openStore } from ${JSON.stringify(entry)};
const s = openStore(${JSON.stringify(dir)}, { waitMs: ${waitMs} });
for (let i = 0; i < ${count}; i++) s.create("pool", { local: { state: "open", title: "t" + i } });`;
	const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "ignore", "inherit"] });
	return new Promise((done) => child.on("exit", (c) => done(c ?? 1)));
}
const nums = (aliases: string[]) => aliases.map((a) => Number(a.split("-")[1]));

test("two processes each create 50 records: 100 unique aliases L-1 to L-100", async () => {
	const dir = storeDir();
	openStore(dir).init({ root: "/r" });
	const codes = await Promise.all([creator(dir, 50, 5000), creator(dir, 50, 5000)]);
	assert.deepEqual(codes, [0, 0]);
	const { records, bad } = openStore(dir).list();
	assert.equal(bad.length, 0);
	assert.equal(records.length, 100);
	const aliases = new Set(records.map((r) => r.alias));
	assert.equal(aliases.size, 100);
	for (let i = 1; i <= 100; i++) assert.ok(aliases.has(`L-${i}`), `L-${i}`);
	assert.equal(new Set(records.map((r) => r.uid)).size, 100);
});

test("a deleted record's alias is not reused", () => {
	const dir = storeDir(), s = openStore(dir);
	s.init({ root: "/r" });
	const a = s.create("pool", { local: { state: "open", title: "a" } });
	rmSync(join(dir, "records", `${a.uid}.json`));
	const b = s.create("pool", { local: { state: "open", title: "b" } });
	assert.equal(a.alias, "L-1");
	assert.equal(b.alias, "L-2");
});

test("a create racing a setPrefix gets one prefix or the other, never a mixed or reused alias", async () => {
	const dir = storeDir(), s = openStore(dir, { waitMs: 5000 });
	s.init({ root: "/r" });
	const run = creator(dir, 60, 5000);
	await new Promise((done) => setTimeout(done, 120));
	s.setPrefix("QA");
	assert.equal(await run, 0);
	const aliases = s.list().records.map((r) => r.alias);
	assert.equal(aliases.length, 60);
	assert.ok(aliases.every((a) => /^(L|QA)-\d+$/.test(a)), aliases.join(" "));
	const all = nums(aliases);
	assert.equal(new Set(all).size, 60);
	const l = nums(aliases.filter((a) => a.startsWith("L-"))), q = nums(aliases.filter((a) => a.startsWith("QA-")));
	if (l.length && q.length) assert.ok(Math.max(...l) < Math.min(...q));
	assert.equal(s.info()?.prefix, "QA");
});

test("init on an existing store merges: next = max, the prefix kept", () => {
	const dir = storeDir(), s = openStore(dir);
	s.init({ root: "/r", prefix: "L", next: 50 });
	const merged = s.init({ root: "/other", prefix: "GAM", next: 3 });
	assert.equal(merged.prefix, "L");
	assert.equal(merged.next, 50);
	assert.equal(merged.root, "/r");
	assert.equal(s.init({ root: "/r", next: 80 }).next, 80);
	assert.equal(s.create("pool", { local: { state: "open", title: "x" } }).alias, "L-80");
});

test("a leftover .tmp is ignored", () => {
	const dir = storeDir(), s = openStore(dir);
	s.init({ root: "/r" });
	const a = s.create("pool", { local: { state: "open", title: "a" } });
	writeFileSync(join(dir, "records", `${uid()}.json.123.abcd.tmp`), "{half");
	const { records, bad } = s.list();
	assert.deepEqual(records.map((r) => r.uid), [a.uid]);
	assert.equal(bad.length, 0);
});

test("create with an existing uid is refused", () => {
	const dir = storeDir(), s = openStore(dir);
	s.init({ root: "/r" });
	const id = uid();
	s.create("pool", { uid: id, local: { state: "open", title: "a" } });
	assert.throws(() => s.create("pool", { uid: id, local: { state: "open", title: "b" } }), StoreRefused);
	assert.equal(s.get(id)?.local.title, "a");
});

test("files are 0600 and folders 0700", () => {
	if (process.platform === "win32") return;
	const dir = storeDir(), s = openStore(dir);
	s.init({ root: "/r" });
	const a = s.create("pool", { local: { state: "open", title: "a" } });
	s.transact(a.uid, "pool", (r) => ({ ...r, local: { ...r.local, title: "b" } }));
	for (const d of [dir, join(dir, "records"), join(dir, "locks")]) assert.equal(statSync(d).mode & 0o777, 0o700, d);
	for (const f of ["store.json", "counter.json", join("records", `${a.uid}.json`)]) assert.equal(statSync(join(dir, f)).mode & 0o777, 0o600, f);
	assert.deepEqual(readdirSync(join(dir, "locks")), []);
});

test("the async store waits for a busy record lock", async () => {
	const dir = storeDir(), s = openStore(dir);
	s.init({ root: "/r" });
	const a = s.create("pool", { local: { state: "open", title: "a" } });
	const lock = join(dir, "locks", `${a.uid}.lock`);
	const token = acquire(lock, { waitMs: 0, host: "h" });
	assert.throws(() => s.transact(a.uid, "pool", (r) => r), StoreBusy);
	setTimeout(() => release(lock, token), 150);
	const out = await openStoreAsync(dir, { waitMs: 3000 }).transact(a.uid, "pool", (r) => ({ ...r, local: { ...r.local, title: "async" } }));
	assert.equal(out?.local.title, "async");
});

test("the async store does not re-run fn when fn itself throws StoreBusy (RV-F004)", async () => {
	const dir = storeDir(), s = openStore(dir);
	s.init({ root: "/r" });
	const a = s.create("pool", { local: { state: "open", title: "a" } });
	let calls = 0;
	await assert.rejects(
		openStoreAsync(dir, { waitMs: 500 }).transact(a.uid, "pool", () => {
			calls++;
			throw new StoreBusy("/elsewhere.lock", "by someone");
		}),
		StoreBusy,
	);
	assert.equal(calls, 1);
});

test("publish.yml installs no npm while holding the OIDC token, and keeps the >= 11.5.1 check (RV-F005)", () => {
	const yml = readFileSync(new URL("../../.github/workflows/publish.yml", import.meta.url), "utf8");
	assert.doesNotMatch(yml, /npm install -g/);
	assert.match(yml, /11\.5\.1/);
});

test("setExt sets, replaces and removes one ext namespace and keeps the others", async () => {
	const dir = storeDir(), s = openStore(dir);
	s.init({ root: "/r" });
	const board = { team: "GAM", statuses: [{ name: "Todo", type: "unstarted" }] };
	assert.deepEqual(s.setExt("ttt", board).ext, { ttt: board });
	assert.deepEqual(s.setExt("sb", { a: 1 }).ext, { ttt: board, sb: { a: 1 } });
	assert.deepEqual(s.setExt("ttt", { team: "G2" }).ext, { ttt: { team: "G2" }, sb: { a: 1 } });
	assert.deepEqual(JSON.parse(readFileSync(join(dir, "store.json"), "utf8")).ext, { ttt: { team: "G2" }, sb: { a: 1 } });
	assert.deepEqual(s.setExt("ttt", undefined).ext, { sb: { a: 1 } });
	assert.throws(() => s.setExt("Bad NS", {}), StoreRefused);
	assert.throws(() => s.setExt("ttt", [] as unknown as Record<string, unknown>), StoreRefused);
	assert.deepEqual((await openStoreAsync(dir).setExt("ttt", { x: true })).ext, { sb: { a: 1 }, ttt: { x: true } });
	assert.throws(() => openStore(storeDir()).setExt("ttt", {}), StoreRefused);
});

test("list() leaves out a reach-offered record unless reach: true; get does the same (0.2.1)", () => {
	const dir = storeDir(), s = openStore(dir);
	s.init({ root: "/r" });
	const plain = s.create("pool", { local: { state: "open", title: "board" } });
	const offered = s.create("pool", { local: { state: "open", title: "dispatch", reach: "offered" } });
	assert.deepEqual(s.list().records.map((r) => r.uid), [plain.uid]);
	assert.deepEqual(s.list({ reach: true }).records.map((r) => r.uid).sort(), [plain.uid, offered.uid].sort());
	assert.equal(s.get(offered.alias), undefined);
	assert.equal(s.get(offered.uid), undefined);
	assert.equal(s.get(offered.alias, { reach: true })?.uid, offered.uid);
	assert.equal(s.get(offered.uid, { reach: true })?.uid, offered.uid);
	assert.throws(() => s.create("ttt", { local: { state: "open", title: "x", reach: "offered" } }), StoreRefused);
});
