import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { openStore } from "../src/index.js";
import { resolveBare } from "../src/rules.js";
import { DAY, iso, storeDir } from "./helpers.js";

test("setPrefix with realias mints new aliases for live and archived records and keeps the old ones", () => {
	const dir = storeDir(), s = openStore(dir);
	s.init({ root: "/r", prefix: "GAM" });
	const a = s.create("ttt", { local: { state: "open", title: "a" } });
	const b = s.create("ttt", { local: { state: "done", title: "b", ended: iso(Date.now() - 8 * DAY) } });
	s.sweep(Date.now());
	assert.equal(s.get("GAM-2", { archived: true })?.uid, b.uid);
	const info = s.setPrefix("L", { realias: true });
	assert.equal(info.prefix, "L");
	const a2 = s.get(a.uid)!, b2 = s.get(b.uid, { archived: true })!;
	assert.deepEqual([a2.alias, a2.aliases], ["L-3", ["GAM-1"]]);
	assert.deepEqual([b2.alias, b2.aliases], ["L-4", ["GAM-2"]]);
	assert.equal(s.get("GAM-1")?.uid, a.uid);
	assert.equal(s.get("L-3")?.uid, a.uid);
	assert.equal(s.create("ttt", { local: { state: "open", title: "c" } }).alias, "L-5");
	const index = new Map(s.list({ archived: true }).records.flatMap((r) => [r.alias, ...r.aliases].map((x) => [x, r.uid] as [string, string])));
	assert.deepEqual(resolveBare("GAM-1", s.info()!, index), { kind: "local", alias: "GAM-1", uid: a.uid });
	assert.deepEqual(resolveBare("3", s.info()!, index), { kind: "local", alias: "L-3", uid: a.uid });
});

test("setPrefix without realias keeps every alias", () => {
	const dir = storeDir(), s = openStore(dir);
	s.init({ root: "/r" });
	const a = s.create("ttt", { local: { state: "open", title: "a" } });
	s.setPrefix("QA");
	assert.deepEqual([s.get(a.uid)!.alias, s.get(a.uid)!.aliases], ["L-1", []]);
});

test("realias handles 5,000 records and leaves no lock behind (RV-F002)", () => {
	const dir = storeDir(), s = openStore(dir);
	s.init({ root: "/r", prefix: "OLD" });
	for (let i = 0; i < 5000; i++) s.create("ttt", { local: { state: "open", title: `t${i}` } });
	s.setPrefix("NEW", { realias: true });
	const { records } = s.list();
	assert.equal(records.length, 5000);
	assert.ok(records.every((r) => r.alias.startsWith("NEW-") && r.aliases.length === 1));
	assert.deepEqual(readdirSync(join(dir, "locks")), []);
});
