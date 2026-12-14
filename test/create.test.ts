import { test, afterEach, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { openStore, StoreRefused } from "../src/index.js";
import { storeDir, uid } from "./helpers.js";

// Inject only the failing filesystem operations in this test process. All store I/O is real.
const real = { linkSync: fs.linkSync, renameSync: fs.renameSync, writeFileSync: fs.writeFileSync, lstatSync: fs.lstatSync };
const error = (code: string) => Object.assign(new Error(code), { code });
function patch(ops: Partial<typeof real>) {
	Object.assign(fs, ops);
	syncBuiltinESMExports();
}
afterEach(() => patch(real));
function setup(t: TestContext) {
	const dir = storeDir(), s = openStore(dir);
	t.after(() => fs.rmSync(dirname(dir), { recursive: true, force: true }));
	s.init({ root: "/r" });
	const input = { uid: uid(), local: { state: "open", title: "first" } } as const;
	const records = join(dir, "records"), file = join(records, `${input.uid}.json`);
	patch({ linkSync: () => { throw error("EOPNOTSUPP"); } });
	return { dir, s, input, records, file };
}

test("EOPNOTSUPP: no partial record and no second creator at publication, even in another process", (t) => {
	const { dir, s, input, records, file } = setup(t);
	let published = 0, hooks = 0;
	patch({ renameSync: (from, to) => {
		if (to === file) {
			assert.equal(hooks, 1);
			assert.equal(dirname(String(from)), records);
			// Stop at the actual publish boundary, not at a timer or just the before hook.
			execFileSync(process.execPath, ["--input-type=module", "-e", `
				import assert from "node:assert/strict";
				import { openStore, StoreBusy } from ${JSON.stringify(new URL("../src/index.js", import.meta.url).href)};
				const other = openStore(${JSON.stringify(dir)});
				assert.deepEqual(other.list(), { records: [], bad: [] });
				assert.throws(() => other.create("ttt", { uid: "${input.uid}", local: { state: "open", title: "second" } }), StoreBusy);
			`], { timeout: 10000 });
			published++;
		}
		real.renameSync(from, to);
		if (to === file) assert.equal(openStore(dir).get(input.uid)?.local.title, "first");
	} });
	const r = s.create("ttt", input, { before: () => hooks++ });
	assert.equal(published, 1);
	assert.equal(hooks, 1);
	assert.throws(() => openStore(dir).create("pool", input), StoreRefused);
	assert.deepEqual(s.list(), { records: [r], bad: [] });
	assert.deepEqual(fs.readdirSync(records), [`${r.uid}.json`]);
	if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

for (const code of ["ENOTSUP", "EPERM", "ENOSYS"])
test(`${code}: invalid input still fails before the hook, valid input round-trips`, (t) => {
	const { s, input } = setup(t);
	patch({ linkSync: () => { throw error(code); } });
	assert.throws(() => s.create("ttt", { ...input, local: { ...input.local, state: "claimed" } }, { before: () => assert.fail() }), StoreRefused);
	assert.equal(s.info()?.next, 1);
	const r = s.create("ttt", input);
	assert.deepEqual(s.get(r.uid), r);
});

function dangling(file: string) {
	fs.symlinkSync(join(dirname(file), "absent"), file, process.platform === "win32" ? "junction" : "file");
}
for (const sub of ["records", "archive"])
test(`a dangling ${sub} entry reserves the uid before the hook`, (t) => {
	const { s, dir, input } = setup(t);
	const file = join(dir, sub, `${input.uid}.json`);
	dangling(file);
	assert.throws(() => s.create("ttt", input, { before: () => assert.fail() }), StoreRefused);
	assert.ok(fs.lstatSync(file).isSymbolicLink());
	assert.equal(s.info()?.next, 1);
});

for (const kind of ["file", "dangling link"])
test(`fallback never replaces a ${kind} left by before`, (t) => {
	const { s, records, input, file } = setup(t);
	const before = () => kind === "file" ? fs.writeFileSync(file, "not JSON") : dangling(file);
	assert.throws(() => s.create("pool", input, { before }), StoreRefused);
	if (kind === "file") assert.equal(fs.readFileSync(file, "utf8"), "not JSON");
	else assert.ok(fs.lstatSync(file).isSymbolicLink());
	assert.deepEqual(fs.readdirSync(records), [`${input.uid}.json`]);
});

test("a hard link collision at publication is still a refusal", (t) => {
	const { s, input, file } = setup(t);
	patch({ linkSync: () => {
		fs.writeFileSync(file, "winner");
		throw error("EEXIST");
	} });
	assert.throws(() => s.create("pool", input), StoreRefused);
	assert.equal(fs.readFileSync(file, "utf8"), "winner");
});

test("an archive entry created by before also reserves the uid", (t) => {
	const { dir, s, input, records } = setup(t);
	const archive = join(dir, "archive", `${input.uid}.json`);
	assert.throws(() => s.create("pool", input, { before: () => fs.writeFileSync(archive, "winner") }), StoreRefused);
	assert.equal(fs.readFileSync(archive, "utf8"), "winner");
	assert.deepEqual(fs.readdirSync(records), []);
});

for (const op of ["write", "link", "lstat", "rename"])
test(`a failed ${op} propagates and leaves no record, temp or lock`, (t) => {
	const { dir, s, input, file, records } = setup(t);
	const failure = error(op === "write" ? "EOPNOTSUPP" : op === "link" ? "EACCES" : "EIO");
	if (op === "write") patch({ writeFileSync: (path, data, options) => {
		if (!String(path).startsWith(`${file}.`)) return real.writeFileSync(path, data, options);
		real.writeFileSync(path, "{partial", options);
		throw failure;
	} });
	if (op === "link") patch({ linkSync: () => { throw failure; } });
	if (op === "lstat") patch({ linkSync: () => {
		// rmSync may also call lstat on the temp file. Fail only the destination probe.
		patch({ lstatSync: new Proxy(real.lstatSync, {
			apply(fn, self, args) {
				if (args[0] === file) throw failure;
				return Reflect.apply(fn, self, args);
			},
		}) });
		throw error("EOPNOTSUPP");
	} });
	if (op === "rename") patch({ renameSync: (from, to) => {
		if (to === file) throw failure;
		real.renameSync(from, to);
	} });
	assert.throws(() => s.create("pool", input), (e) => e === failure);
	assert.deepEqual(fs.readdirSync(records), []);
	assert.deepEqual(fs.readdirSync(join(dir, "locks")), []);
});
