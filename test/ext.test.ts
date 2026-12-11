import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { openStore, openStoreAsync } from "../src/index.js";
import { storeDir } from "./helpers.js";

const entry = new URL("../src/index.js", import.meta.url).href;
function bumper(dir: string, n: number): Promise<number> {
	const code = `import { openStore } from ${JSON.stringify(entry)};
const s = openStore(${JSON.stringify(dir)}, { waitMs: 5000 });
for (let i = 0; i < ${n}; i++) s.updateExt("ttt", (old) => ({ ...old, n: ((old?.n) ?? 0) + 1 }));`;
	const c = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "ignore", "inherit"] });
	return new Promise((done) => c.on("exit", (x) => done(x ?? 1)));
}

test("updateExt is a read-modify-write under the store lock: two processes lose no update", async () => {
	const dir = storeDir(), s = openStore(dir);
	s.init({ root: "/r" });
	s.setExt("sb", { keep: true });
	assert.deepEqual(await Promise.all([bumper(dir, 40), bumper(dir, 40)]), [0, 0]);
	assert.deepEqual(s.info()?.ext.ttt, { n: 80 });
	assert.deepEqual(s.info()?.ext.sb, { keep: true });
});

test("updateExt passes a copy, removes a namespace on undefined, and the async store has it", async () => {
	const dir = storeDir(), s = openStore(dir);
	s.init({ root: "/r" });
	s.setExt("ttt", { a: { b: 1 } });
	s.updateExt("ttt", (old) => {
		(old!.a as { b: number }).b = 2;
		return undefined;
	});
	assert.equal(s.info()?.ext.ttt, undefined);
	const info = await openStoreAsync(dir).updateExt("ttt", (old) => ({ fresh: old === undefined }));
	assert.deepEqual(info.ext.ttt, { fresh: true });
});

test("a store.json write nested in an updateExt callback throws, and nothing is lost (RV-F005)", () => {
	const dir = storeDir(), s = openStore(dir);
	s.init({ root: "/r" });
	assert.throws(() => s.updateExt("ttt", () => { s.setBinding({ source: "linear", targets: ["MP"] }); return { board: 1 }; }), /updateExt/);
	assert.throws(() => s.updateExt("ttt", () => { s.setExt("sb", { x: 1 }); return { board: 1 }; }), /updateExt/);
	assert.equal(s.info()?.binding, undefined);
	assert.equal(s.info()?.ext.ttt, undefined);
	// inside exclusive, the store's own calls still nest
	s.exclusive(() => { s.setExt("sb", { y: 1 }); s.updateExt("ttt", () => ({ z: 1 })); });
	assert.deepEqual(s.info()?.ext, { sb: { y: 1 }, ttt: { z: 1 } });
});
