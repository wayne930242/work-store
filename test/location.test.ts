import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configHome, projectRoot, storeDirFor, storeKey } from "../src/index.js";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const fresh = () => realpathSync.native(mkdtempSync(join(tmpdir(), "ws-loc-")));
const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "init.defaultBranch=main", ...args], { cwd, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
const repo = (dir: string) => {
	mkdirSync(dir, { recursive: true });
	git(dir, "init", "-q");
	writeFileSync(join(dir, "a.txt"), "a");
	git(dir, "add", "a.txt");
	git(dir, "commit", "-q", "-m", "a");
	return dir;
};

test("a main checkout keys by sha256 of its native real path, and sb's poolKey is its first 16 digits", () => {
	const t = fresh(), main = repo(join(t, "Main"));
	mkdirSync(join(main, "src", "deep"), { recursive: true });
	const r = projectRoot(join(main, "src", "deep"));
	assert.deepEqual(r, { root: main, git: true });
	assert.equal(storeKey(main), sha(realpathSync.native(main)));
	assert.match(storeKey(main), /^[0-9a-f]{64}$/);
	assert.equal(storeKey(main).slice(0, 16), sha(main).slice(0, 16));
});

test("a missing tail resolves from its nearest existing parent", () => {
	const t = fresh(), main = repo(join(t, "m"));
	assert.deepEqual(projectRoot(join(main, "not", "yet")), { root: main, git: true });
});

test("a linked worktree gives its main checkout; one whose gitdir does not point back gives itself", () => {
	const t = fresh(), main = repo(join(t, "m"));
	git(main, "worktree", "add", "-q", join(t, "w1"));
	assert.deepEqual(projectRoot(join(t, "w1")), { root: main, git: true });
	git(main, "worktree", "add", "-q", join(t, "w2"));
	const reg = readFileSync(join(t, "w2", ".git"), "utf8").trim().slice("gitdir: ".length);
	writeFileSync(join(reg, "gitdir"), join(t, "elsewhere", ".git") + "\n");
	assert.deepEqual(projectRoot(join(t, "w2")), { root: join(t, "w2"), git: true });
});

test("submodule checkouts, their worktrees and nested submodules give the superproject", () => {
	const t = fresh(), s = repo(join(t, "S"));
	const mod = join(s, ".git", "modules", "apps", "v3");
	mkdirSync(mod, { recursive: true });
	mkdirSync(join(s, "apps", "v3"), { recursive: true });
	writeFileSync(join(s, "apps", "v3", ".git"), "gitdir: ../../.git/modules/apps/v3\n");
	assert.deepEqual(projectRoot(join(s, "apps", "v3")), { root: s, git: true });
	// nested submodule
	mkdirSync(join(mod, "modules", "lib"), { recursive: true });
	mkdirSync(join(s, "apps", "v3", "lib"), { recursive: true });
	writeFileSync(join(s, "apps", "v3", "lib", ".git"), "gitdir: ../../../.git/modules/apps/v3/modules/lib\n");
	assert.deepEqual(projectRoot(join(s, "apps", "v3", "lib")), { root: s, git: true });
	// a linked worktree of the submodule, outside the superproject
	const reg = join(mod, "worktrees", "w");
	mkdirSync(reg, { recursive: true });
	const w = join(t, "v3-w");
	mkdirSync(w);
	writeFileSync(join(w, ".git"), `gitdir: ${reg}\n`);
	writeFileSync(join(reg, "gitdir"), join(w, ".git") + "\n");
	writeFileSync(join(reg, "commondir"), "../..\n");
	assert.deepEqual(projectRoot(w), { root: s, git: true });
});

test("a folder outside git gives itself", () => {
	const t = fresh();
	mkdirSync(join(t, "plain"));
	assert.deepEqual(projectRoot(join(t, "plain")), { root: join(t, "plain"), git: false });
});

test("two registered worktrees of a bare repository share the git folder as root", () => {
	const t = fresh(), main = repo(join(t, "m"));
	git(t, "clone", "-q", "--bare", main, join(t, "B.git"));
	git(join(t, "B.git"), "worktree", "add", "-q", join(t, "b1"));
	git(join(t, "B.git"), "worktree", "add", "-q", "-b", "other", join(t, "b2"));
	const a = projectRoot(join(t, "b1")), b = projectRoot(join(t, "b2"));
	assert.deepEqual(a, { root: join(t, "B.git"), git: true });
	assert.deepEqual(b, a);
});

test("a --separate-git-dir main checkout and a pointer at another repository's git folder give the folder itself", () => {
	const t = fresh();
	mkdirSync(join(t, "X"));
	git(join(t, "X"), "init", "-q", "--separate-git-dir", join(t, "G"));
	assert.deepEqual(projectRoot(join(t, "X")), { root: join(t, "X"), git: true });
	const other = repo(join(t, "other"));
	mkdirSync(join(t, "Y"));
	writeFileSync(join(t, "Y", ".git"), `gitdir: ${join(other, ".git")}\n`);
	assert.deepEqual(projectRoot(join(t, "Y")), { root: join(t, "Y"), git: true });
});

test("a store folder inside a checkout is refused; $HOME without .git is allowed", () => {
	const t = fresh(), main = repo(join(t, "m"));
	assert.throws(() => storeDirFor(main, { env: { TTT_CONFIG_HOME: join(main, ".cfg") }, platform: "darwin", home: t }), /must be outside the checkout/);
	const home = join(t, "home");
	mkdirSync(home);
	const r = storeDirFor(home, { env: {}, platform: "darwin", home });
	assert.equal(r.root, home);
	assert.equal(r.key, storeKey(home));
	assert.equal(r.dir, join(home, ".config", "ttt", "projects", r.key, "work"));
	const ok = storeDirFor(main, { env: { XDG_CONFIG_HOME: join(t, "x") }, platform: "linux", home });
	assert.equal(ok.dir, join(t, "x", "ttt", "projects", storeKey(main), "work"));
});

test("configHome matches ttt's table", () => {
	assert.equal(configHome("linux", { TTT_CONFIG_HOME: "/c/t" }, "/h"), "/c/t");
	assert.equal(configHome("linux", { TTT_CONFIG_HOME: "/c/t", XDG_CONFIG_HOME: "/x" }, "/h"), "/c/t");
	assert.equal(configHome("linux", { XDG_CONFIG_HOME: "/x" }, "/h"), "/x/ttt");
	assert.equal(configHome("darwin", {}, "/h"), "/h/.config/ttt");
	assert.equal(configHome("win32", { APPDATA: "C:\\Users\\a\\AppData\\Roaming" }, "C:\\Users\\a"), "C:\\Users\\a\\AppData\\Roaming\\ttt");
	assert.equal(configHome("win32", {}, "C:\\Users\\a"), "C:\\Users\\a\\AppData\\Roaming\\ttt");
	assert.equal(configHome("win32", { XDG_CONFIG_HOME: "/x" }, "C:\\Users\\a"), "C:\\Users\\a\\AppData\\Roaming\\ttt");
});

test("location.ts imports no node:child_process", () => {
	const src = readFileSync(new URL("../../src/location.ts", import.meta.url), "utf8");
	assert.doesNotMatch(src, /child_process/);
});
