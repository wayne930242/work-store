import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, readFileSync } from "node:fs";
import { BadRecordError, openStore } from "../src/index.js";
import { plant, record, storeDir, uid } from "./helpers.js";

test("one bad JSON file among three gives 2 records and 1 bad", () => {
	const dir = storeDir();
	const a = record(), b = record();
	plant(dir, a);
	plant(dir, b);
	const broken = plant(dir, "{not json", uid());
	const { records, bad } = openStore(dir).list();
	assert.deepEqual(records.map((r) => r.uid).sort(), [a.uid, b.uid].sort());
	assert.deepEqual(bad, [{ file: broken, reason: "not JSON" }]);
});

test("v 2 is reported as newer, and transact refuses to write it", () => {
	const dir = storeDir();
	const newer = { ...record(), v: 2, future: { x: 1 } };
	const file = plant(dir, newer);
	const s = openStore(dir);
	const { records, bad } = s.list();
	assert.equal(records.length, 0);
	assert.match(bad[0]!.reason, /newer schema v2/);
	const text = readFileSync(file, "utf8");
	assert.throws(() => s.transact(newer.uid, "pool", (r) => r), BadRecordError);
	assert.equal(readFileSync(file, "utf8"), text);
});

test("a uid that differs from its file name is bad", () => {
	const dir = storeDir();
	const r = record();
	plant(dir, r, uid());
	const { records, bad } = openStore(dir).list();
	assert.equal(records.length, 0);
	assert.match(bad[0]!.reason, /differs from the file name/);
});

test("a missing store folder is an empty list; an unreadable folder throws", () => {
	const dir = storeDir();
	assert.deepEqual(openStore(dir).list(), { records: [], bad: [] });
	if (process.platform === "win32" || process.getuid?.() === 0) return;
	plant(dir, record());
	chmodSync(`${dir}/records`, 0o000);
	try {
		assert.throws(() => openStore(dir).list(), /EACCES/);
	} finally {
		chmodSync(`${dir}/records`, 0o700);
	}
});

test("local.reach other than \"offered\" is bad (0.2.1)", () => {
	const dir = storeDir();
	plant(dir, record({ local: { reach: "other" } as never }));
	const ok = record({ local: { reach: "offered" } });
	plant(dir, ok);
	const { records, bad } = openStore(dir).list({ reach: true });
	assert.deepEqual(records.map((r) => r.uid), [ok.uid]);
	assert.match(bad[0]!.reason, /reach/);
});
