import { test } from "node:test";
import assert from "node:assert/strict";
import { OwnershipError, openStore } from "../src/index.js";
import { handOp, isRefusal, phase, step, TIME_BLOCK } from "../src/rules.js";
import type { Holder, WorkRecord, Writer } from "../src/schema.js";
import { DEVICE, plant, record, SESSION, storeDir, T0, USER } from "./helpers.js";

const S2: Holder = { kind: "session", session: "01b00000-bbbb", name: "web" };
const U2: Holder = { kind: "user", user: "alice" };
const D2: Holder = { kind: "device", device: "box3", label: "Box 3" };
const held = (h: Holder, extra = {}) => record({ state: "claimed", holder: h, local: extra });
function write(base: WorkRecord, writer: Writer, to: Holder): "ok" | "refused" {
	const dir = storeDir();
	plant(dir, base);
	try {
		openStore(dir).transact(base.uid, writer, (r) => {
			const out = handOp(r, to, T0);
			assert.ok(!isRefusal(out), JSON.stringify(out));
			return out;
		});
		return "ok";
	} catch (e) {
		if (e instanceof OwnershipError) return "refused";
		throw e;
	}
}

test("row 22: claimed → hand → claimed, and no other phase hands", () => {
	assert.ok(TIME_BLOCK.some((t) => t.row === "22" && t.event === "hand"));
	assert.equal(step("claimed", "hand", { now: T0 }), "claimed");
	for (const s of ["pool-open", "ttt-open", "backlog", "ended"] as const) assert.ok(isRefusal(step(s, "hand", { now: T0 })));
});

test("handOp changes the holder within its kind and refuses another kind or the same holder", () => {
	const out = handOp(held(SESSION), S2, T0);
	assert.ok(!isRefusal(out) && phase(out, T0) === "claimed" && (out.local.holder as { session: string }).session === S2.session);
	for (const [from, to] of [[SESSION, USER], [USER, DEVICE], [DEVICE, SESSION]] as const) {
		const r = handOp(held(from), to, T0);
		assert.ok(isRefusal(r) && r.code === "holder");
	}
	const same = handOp(held(SESSION), SESSION, T0);
	assert.ok(isRefusal(same) && same.code === "holder");
	const open = handOp(record(), S2, T0);
	assert.ok(isRefusal(open) && open.code === "transition");
});

test("a hand is written by the holder's side only", () => {
	const W: Writer[] = ["pool", "mirror", "watch", "ttt", "sync"];
	const cases: [Holder, Holder, Writer[]][] = [[SESSION, S2, ["pool", "mirror"]], [DEVICE, D2, ["pool"]], [USER, U2, ["ttt"]]];
	for (const [from, to, ok] of cases) for (const w of W) assert.equal(write(held(from), w, to), ok.includes(w) ? "ok" : "refused", `${from.kind} by ${w}`);
});

test("a ttt reassign of a user-held record moves for {user} to the new holder in the same write", () => {
	const base = held(USER, { for: { user: "weihung" } });
	const out = handOp(base, U2, T0);
	assert.ok(!isRefusal(out) && out.local.for && "user" in out.local.for && out.local.for.user === "alice");
	assert.equal(write(base, "ttt", U2), "ok");
	const dir = storeDir();
	plant(dir, base);
	assert.throws(() => openStore(dir).transact(base.uid, "ttt", (r) => ((r.local.for = { user: "bob" }), r)), OwnershipError);
});
