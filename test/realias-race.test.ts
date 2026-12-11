import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { openStore } from "../src/index.js";
import { storeDir } from "./helpers.js";

const entry = new URL("../src/index.js", import.meta.url).href;

for (const waitMs of [20_000, 0])
test(`a create racing a realias from another process leaves no record on the old prefix, waitMs ${waitMs} (RV-F003, RV-F010)`, async () => {
	const dir = storeDir(), s = openStore(dir, { waitMs });
	openStore(dir).init({ root: "/r", prefix: "MP" });
	for (let i = 0; i < 1500; i++) openStore(dir).create("ttt", { local: { state: "open", title: `t${i}` } });
	const code = `import { openStore } from ${JSON.stringify(entry)};
const s = openStore(${JSON.stringify(dir)}, { waitMs: 20000 });
const end = Date.now() + 2500;
while (Date.now() < end) s.create("pool", { local: { state: "open", title: "racer" } });`;
	const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "ignore", "inherit"] });
	const exit = new Promise<number>((done) => child.on("exit", (c) => done(c ?? 1)));
	await new Promise((done) => setTimeout(done, 300));
	s.setPrefix("L", { realias: true });
	assert.equal(await exit, 0);
	const left = s.list({ archived: true }).records.filter((r) => !r.alias.startsWith("L-"));
	const racers = s.list().records.filter((r) => r.local.title === "racer");
	assert.ok(racers.length > 0, "the child created records");
	// a racer created after the realias finished gets L- from the counter; one created during it is realiased by the second pass
	assert.deepEqual(left.map((r) => r.alias), []);
});
