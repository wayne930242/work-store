import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectRoot } from "../src/index.js";

const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "init.defaultBranch=main", ...a], { cwd, stdio: "ignore" });
/** A superproject S with a hand-built submodule apps/v3 (and lib inside it), as `git submodule` lays them out. */
function layout(o: { v3ttt: boolean; libttt: boolean }) {
	const t = realpathSync.native(mkdtempSync(join(tmpdir(), "ws-sub-")));
	const s = join(t, "S");
	mkdirSync(s);
	git(s, "init", "-q");
	const mod = join(s, ".git", "modules", "apps", "v3"), lib = join(mod, "modules", "lib");
	mkdirSync(lib, { recursive: true });
	writeFileSync(join(mod, "config"), "[core]\n\tworktree = ../../../../apps/v3\n");
	writeFileSync(join(lib, "config"), "[core]\n\tworktree = ../../../../../../apps/v3/lib\n");
	mkdirSync(join(s, "apps", "v3", "lib", "src"), { recursive: true });
	writeFileSync(join(s, "apps", "v3", ".git"), "gitdir: ../../.git/modules/apps/v3\n");
	writeFileSync(join(s, "apps", "v3", "lib", ".git"), "gitdir: ../../../.git/modules/apps/v3/modules/lib\n");
	if (o.v3ttt) mkdirSync(join(s, "apps", "v3", ".ttt"));
	if (o.libttt) mkdirSync(join(s, "apps", "v3", "lib", ".ttt"));
	// a linked worktree of v3, outside the superproject
	const reg = join(mod, "worktrees", "w"), w = join(t, "v3-w");
	mkdirSync(reg, { recursive: true });
	mkdirSync(w);
	if (o.v3ttt) mkdirSync(join(w, ".ttt"));
	writeFileSync(join(w, ".git"), `gitdir: ${reg}\n`);
	writeFileSync(join(reg, "gitdir"), join(w, ".git") + "\n");
	writeFileSync(join(reg, "commondir"), "../..\n");
	return { s, v3: join(s, "apps", "v3"), lib: join(s, "apps", "v3", "lib"), w };
}

test("a submodule with its own .ttt/ is its own root, and so is a worktree of it", () => {
	const l = layout({ v3ttt: true, libttt: false });
	assert.deepEqual(projectRoot(l.v3), { root: l.v3, git: true });
	assert.deepEqual(projectRoot(join(l.v3, "lib", "src")), { root: l.v3, git: true }, "a nested submodule without .ttt maps to the nearest one with it");
	assert.deepEqual(projectRoot(l.w), { root: l.v3, git: true });
});

test("a submodule without .ttt/ still maps to the superproject", () => {
	const l = layout({ v3ttt: false, libttt: false });
	assert.deepEqual(projectRoot(l.v3), { root: l.s, git: true });
	assert.deepEqual(projectRoot(l.lib), { root: l.s, git: true });
	assert.deepEqual(projectRoot(l.w), { root: l.s, git: true });
});

test("a nested submodule with its own .ttt/ is its own root", () => {
	const l = layout({ v3ttt: false, libttt: true });
	assert.deepEqual(projectRoot(join(l.lib, "src")), { root: l.lib, git: true });
	assert.deepEqual(projectRoot(l.v3), { root: l.s, git: true });
});
