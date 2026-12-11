import { test } from "node:test";
import assert from "node:assert/strict";
import { openStore, StoreRefused } from "../src/index.js";
import { bindOp, isRefusal, parseLink, refuseCrossSource, resolveBare } from "../src/rules.js";
import type { StoreInfo } from "../src/schema.js";
import { record, REMOTE, storeDir, T0 } from "./helpers.js";

const info = (o: Partial<StoreInfo> = {}): StoreInfo => ({ v: 1, root: "/r", key: "k", remoteKeys: [], ext: {}, prefix: "L", next: 1, ...o });

test("a prefix equal to a remote key is refused by init, setPrefix and setRemoteKeys", () => {
	assert.throws(() => openStore(storeDir()).init({ root: "/r", prefix: "MP", remoteKeys: ["mp"] }), StoreRefused);
	const s = openStore(storeDir());
	s.init({ root: "/r", remoteKeys: ["MP"] });
	assert.throws(() => s.setPrefix("MP"), StoreRefused);
	assert.throws(() => s.setRemoteKeys(["MP", "l"]), StoreRefused);
	assert.equal(s.setPrefix("GAM").prefix, "GAM");
	assert.deepEqual(s.setRemoteKeys(["MP", "QA"]).remoteKeys, ["MP", "QA"]);
	assert.throws(() => s.setPrefix("qa"), StoreRefused);
});

test("bare 3 resolves both ways; keyed ids, aliases and local: through the alias index", () => {
	const index = new Map([["L-3", "p_aaaaaaaaaa"], ["MP-1", "p_bbbbbbbbbb"], ["GAM-1", "p_cccccccccc"]]);
	assert.deepEqual(resolveBare("3", info({ remoteKeys: ["MP"] }), index), { kind: "ticket", id: "MP-3" });
	assert.deepEqual(resolveBare("3", info(), index), { kind: "local", alias: "L-3", uid: "p_aaaaaaaaaa" });
	assert.deepEqual(resolveBare("mp-12", info({ remoteKeys: ["MP"] }), index), { kind: "ticket", id: "MP-12" });
	assert.deepEqual(resolveBare("MP-1", info({ remoteKeys: ["MP"] }), index), { kind: "ticket", id: "MP-1" }, "a colliding old alias is remote unless local:");
	assert.deepEqual(resolveBare("local:MP-1", info({ remoteKeys: ["MP"] }), index), { kind: "local", alias: "MP-1", uid: "p_bbbbbbbbbb" });
	assert.deepEqual(resolveBare("GAM-1", info({ remoteKeys: ["MP"] }), index), { kind: "local", alias: "GAM-1", uid: "p_cccccccccc" });
	assert.deepEqual(resolveBare("L-9", info({ remoteKeys: ["MP"] }), index), { kind: "local", alias: "L-9" });
	assert.deepEqual(resolveBare("item:p_dddddddddd", info(), index), { kind: "item", uid: "p_dddddddddd" });
	assert.deepEqual(resolveBare("p_dddddddddd", info(), index), { kind: "item", uid: "p_dddddddddd" });
	assert.deepEqual(resolveBare("ticket:ENG-4", info(), index), { kind: "ticket", id: "ENG-4" });
	assert.equal(resolveBare("??", info(), index).kind, "unknown");
});

test("refuseCrossSource and bindOp", () => {
	const linear = info({ binding: { source: "linear", targets: ["MP", "QA"] } });
	const gh = record({ remote: { source: "github", target: "wayne930242/work-store", id: "#4" } });
	assert.equal(refuseCrossSource(gh, linear, "close")?.code, "cross-source");
	assert.equal(refuseCrossSource(record({ remote: { ...REMOTE, target: "OPS" } }), linear, "handoff")?.code, "cross-source");
	assert.equal(refuseCrossSource(record({ remote: REMOTE }), info(), "bind")?.code, "binding");
	assert.equal(refuseCrossSource(record({ remote: { ...REMOTE, target: "QA", id: "QA-1" } }), linear, "close"), undefined);
	assert.equal(refuseCrossSource(record(), linear, "close"), undefined);
	const noBinding = bindOp(record(), REMOTE, info(), T0);
	assert.ok(isRefusal(noBinding) && noBinding.code === "binding");
	const bound = bindOp(record({ remote: REMOTE }), { ...REMOTE, id: "MP-2" }, linear, T0);
	assert.ok(isRefusal(bound) && bound.code === "bound");
	const ok = bindOp(record(), { ...REMOTE, target: "QA", id: "QA-9" }, linear, T0);
	assert.ok(!isRefusal(ok) && ok.remote?.id === "QA-9" && ok.remote.bound === new Date(T0).toISOString());
	const cross = bindOp(record(), { source: "gitlab", target: "g/p", id: "#1" }, linear, T0);
	assert.ok(isRefusal(cross) && cross.code === "cross-source");
});

test("parseLink reads the six kinds", () => {
	assert.deepEqual(parseLink("car:817d7ebf1"), { kind: "car", ref: "817d7ebf1" });
	assert.deepEqual(parseLink("train:2026-12-09-a"), { kind: "train", ref: "2026-12-09-a" });
	assert.deepEqual(parseLink("ticket:MP-6804"), { kind: "ticket", ref: "MP-6804" });
	assert.deepEqual(parseLink("release:rest-api-v3/prod@1.65.0"), { kind: "release", ref: "rest-api-v3/prod@1.65.0" });
	assert.deepEqual(parseLink("todo:01a253b4#38"), { kind: "todo", ref: "01a253b4#38" });
	assert.deepEqual(parseLink("item:p_k3f7qa2bcd"), { kind: "item", ref: "p_k3f7qa2bcd" });
	for (const bad of ["car:xyz", "item:p_1", "nope:1", "ticket:", "MP-1"]) assert.equal(parseLink(bad), undefined, bad);
});

test("local aliases resolve case-insensitively (RV-F009)", () => {
	const index = new Map([["L-3", "p_aaaaaaaaaa"], ["GAM-1", "p_cccccccccc"]]);
	assert.deepEqual(resolveBare("l-3", info(), index), { kind: "local", alias: "L-3", uid: "p_aaaaaaaaaa" });
	assert.deepEqual(resolveBare("gam-1", info({ remoteKeys: ["MP"] }), index), { kind: "local", alias: "GAM-1", uid: "p_cccccccccc" });
	assert.deepEqual(resolveBare("local:gam-1", info(), index), { kind: "local", alias: "GAM-1", uid: "p_cccccccccc" });
});

test("bindOp refuses a reach-offered record (0.2.1)", () => {
	const linear = info({ binding: { source: "linear", targets: ["MP"] } });
	const out = bindOp(record({ local: { reach: "offered" } }), REMOTE, linear, T0);
	assert.ok(isRefusal(out) && out.code === "reach");
});
