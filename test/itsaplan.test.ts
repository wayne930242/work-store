import { test } from "node:test";
import assert from "node:assert/strict";
import { openStore, StoreRefused } from "../src/index.js";
import { bindOp, isRefusal, refuseCrossSource, validate } from "../src/rules.js";
import type { Remote, StoreInfo } from "../src/schema.js";
import { record, storeDir, T0 } from "./helpers.js";

// An It's a Plan ticket: the target is the site (the API root without its scheme) and the project ref, the id is KEY-<number>.
const SITE = "plan.example.com/api";
const TARGET = `${SITE}/acme.MKT`;
const PLAN: Remote = { source: "itsaplan", target: TARGET, id: "MKT-42", url: "https://plan.example.com/issue/9001" };
const info = (o: Partial<StoreInfo> = {}): StoreInfo => ({ v: 1, root: "/r", key: "k", remoteKeys: ["MKT"], ext: {}, prefix: "L", next: 1, ...o });

test("itsaplan is a known source: a record bound to an It's a Plan ticket validates and is stored as given (0.3.0)", () => {
	const r = record({ remote: PLAN });
	assert.equal(validate(r), r);
	const s = openStore(storeDir());
	s.init({ root: "/r", remoteKeys: ["MKT"] });
	const made = s.create("sync", { local: { state: "open", title: "Launch page" }, remote: PLAN });
	assert.deepEqual(s.get(made.uid)?.remote, PLAN);
});

test("setBinding takes an itsaplan binding of <site>/<project> targets, and only that source keeps them", () => {
	const dir = storeDir();
	const s = openStore(dir);
	s.init({ root: "/r" });
	const other = "localhost:8080/api/acme.OPS";
	assert.deepEqual(s.setBinding({ source: "itsaplan", targets: [TARGET, other] }).binding, { source: "itsaplan", targets: [TARGET, other] });
	assert.deepEqual(openStore(dir).info()?.binding, { source: "itsaplan", targets: [TARGET, other] });
	assert.throws(() => s.setBinding({ source: "plane" as never, targets: ["x"] }), StoreRefused, "an unknown source stays refused");
});

test("an itsaplan target must carry the site and the project: <site>/<project>, no scheme", () => {
	for (const target of ["acme.MKT", "https://plan.example.com/api/acme.MKT", "plan.example.com/api/", "/acme.MKT", "plan.example.com//acme.MKT", "plan example.com/acme.MKT"]) {
		const bad = validate(record({ remote: { ...PLAN, target } })) as { bad?: string };
		assert.match(bad.bad ?? "", /<site>\/<project>/, target);
		const s = openStore(storeDir());
		s.init({ root: "/r" });
		assert.throws(() => s.setBinding({ source: "itsaplan", targets: [target] }), StoreRefused, target);
	}
	// Other sources keep their own target shapes (a Linear team key has no slash)
	assert.ok(!("bad" in validate(record({ remote: { source: "linear", target: "MP", id: "MP-1" } }))));
});

test("refuseCrossSource and bindOp keep an itsaplan binding to its own site and project", () => {
	const plan = info({ binding: { source: "itsaplan", targets: [TARGET] } });
	assert.equal(refuseCrossSource(record({ remote: PLAN }), plan, "close"), undefined);
	assert.equal(refuseCrossSource(record({ remote: { ...PLAN, target: "other.example.com/api/acme.MKT" } }), plan, "handoff")?.code, "cross-source", "same project on another site");
	assert.equal(refuseCrossSource(record({ remote: { source: "trello", target: TARGET, id: "MKT-42" } }), plan, "close")?.code, "cross-source", "a Trello record is not an It's a Plan ticket");
	const bound = bindOp(record(), PLAN, plan, T0);
	assert.ok(!isRefusal(bound) && bound.remote?.source === "itsaplan" && bound.remote.target === TARGET && bound.remote.id === "MKT-42");
});
