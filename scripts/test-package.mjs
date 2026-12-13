// Packs the tarball (or takes one as the first argument), installs it in a temporary folder and imports both entry points from it.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(new URL("..", import.meta.url).pathname);
const work = mkdtempSync(join(tmpdir(), "work-store-pkg-"));
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
try {
	let tgz = process.argv[2] ? resolve(process.argv[2]) : undefined;
	if (!tgz) {
		execFileSync(npm, ["pack", "--pack-destination", work], { cwd: root, stdio: ["ignore", "ignore", "inherit"] });
		const name = readdirSync(work).find((n) => n.endsWith(".tgz"));
		if (!name) throw new Error("npm pack made no tarball");
		tgz = join(work, name);
	}
	const app = join(work, "app");
	mkdirSync(app);
	writeFileSync(join(app, "package.json"), JSON.stringify({ name: "work-store-package-test", private: true, type: "module" }));
	execFileSync(npm, ["install", "--no-audit", "--no-fund", "--ignore-scripts", tgz], { cwd: app, stdio: ["ignore", "ignore", "inherit"] });
	const check = `
import * as store from "@weihung1017/work-store";
import * as rules from "@weihung1017/work-store/rules";
const need = (m, names, where) => { for (const n of names) if (typeof m[n] === "undefined") throw new Error(where + " lacks " + n); };
need(store, ["openStore", "openStoreAsync", "configHome", "projectRoot", "storeKey", "storeDirFor", "procStart", "StoreBusy", "OwnershipError"], ".");
need(rules, ["validate", "SOURCES", "targetProblem", "allowed", "blocks", "claimable", "linkStateFrom", "claimOp", "releaseOp", "untilOp", "bindOp", "shelveOp", "reopenOp", "phase", "TIME_BLOCK", "step", "parseLink", "resolveBare", "refuseCrossSource"], "./rules");
if (rules.TIME_BLOCK.length < 21) throw new Error("TIME_BLOCK is short");
console.log("test:package ok: . and ./rules import from the packed tarball");
`;
	writeFileSync(join(app, "check.mjs"), check);
	execFileSync(process.execPath, ["check.mjs"], { cwd: app, stdio: "inherit" });
} finally {
	rmSync(work, { recursive: true, force: true });
}
