import { test } from "node:test";
import assert from "node:assert/strict";
import { openStore, openStoreAsync, StoreRefused } from "../src/index.js";
import { storeDir } from "./helpers.js";

test("the async exclusive refuses a promise-returning callback (RV-F004)", async () => {
	const dir = storeDir(), a = openStoreAsync(dir);
	await a.init({ root: "/r" });
	// @ts-expect-error: an async callback is refused at the type level
	await assert.rejects(a.exclusive(async () => 1), StoreRefused);
	const thenable = { then: () => undefined };
	// @ts-expect-error: a thenable result is refused at the type level too
	await assert.rejects(a.exclusive(() => thenable), StoreRefused);
	assert.throws(() => openStore(dir).exclusive((() => Promise.resolve(1)) as unknown as () => number), StoreRefused);
	assert.equal(await a.exclusive(() => 3), 3);
});

test("a nested exclusive keeps the outer one reentrant (RV-F009)", () => {
	const dir = storeDir(), s = openStore(dir);
	s.init({ root: "/r" });
	const out = s.exclusive(() => {
		assert.equal(s.exclusive(() => 1), 1);
		s.setPrefix("QA");
		return "ok";
	});
	assert.equal(out, "ok");
	assert.equal(s.info()?.prefix, "QA");
});
