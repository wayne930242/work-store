import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** ttt's `configHome` (`personal-paths.ts`), verbatim: TTT_CONFIG_HOME, else %APPDATA%\ttt on Windows, else $XDG_CONFIG_HOME/ttt, else ~/.config/ttt. */
export function configHome(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
	const p = platform === "win32" ? path.win32 : path.posix;
	if (env.TTT_CONFIG_HOME) return p.resolve(env.TTT_CONFIG_HOME);
	return p.join(platform === "win32" ? env.APPDATA || p.join(home, "AppData", "Roaming") : env.XDG_CONFIG_HOME || p.join(home, ".config"), "ttt");
}

/** The disk's real path (`realpathSync.native`, the case APFS stores); a missing tail is resolved from its nearest existing parent. */
export function physical(p: string): string {
	const abs = path.resolve(p);
	try {
		return realpathSync.native(abs);
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
		const parent = path.dirname(abs);
		if (parent === abs) throw e;
		return path.join(physical(parent), path.basename(abs));
	}
}

const kindOf = (p: string): "dir" | "file" | undefined => {
	try {
		const s = lstatSync(p);
		return s.isDirectory() ? "dir" : s.isFile() ? "file" : undefined;
	} catch {
		return undefined;
	}
};
const readLine = (p: string): string | undefined => {
	try {
		return readFileSync(p, "utf8").trim();
	} catch {
		return undefined;
	}
};
const same = (a: string, b: string) => {
	try {
		return physical(a) === physical(b);
	} catch {
		return false;
	}
};
/** The parent of the first path segment named `.git`, or undefined when there is none. */
function aboveFirstDotGit(common: string): string | undefined {
	const parts = common.split(path.sep);
	const i = parts.indexOf(".git");
	return i < 0 ? undefined : parts.slice(0, i).join(path.sep) || path.sep;
}

/** The project a folder belongs to (spec §3), read from files only: no process is spawned. */
export function projectRoot(folder: string): { root: string; git: boolean } {
	const p = physical(folder);
	let dir = p;
	for (;;) {
		const kind = kindOf(path.join(dir, ".git"));
		if (kind) return { root: rootOf(dir, kind), git: true };
		const parent = path.dirname(dir);
		if (parent === dir) return { root: p, git: false };
		dir = parent;
	}
}
function rootOf(dir: string, kind: "dir" | "file"): string {
	const dot = path.join(dir, ".git");
	let common: string;
	let linked = false;
	if (kind === "dir") common = dot;
	else {
		const line = readLine(dot);
		if (!line?.startsWith("gitdir:")) return dir;
		let g: string;
		try {
			g = physical(path.resolve(dir, line.slice("gitdir:".length).trim()));
		} catch {
			return dir;
		}
		if (path.basename(path.dirname(g)) === "worktrees") {
			linked = true;
			const back = readLine(path.join(g, "gitdir")), cd = readLine(path.join(g, "commondir"));
			if (!back || !cd || !same(path.resolve(g, back), dot)) return dir;
			try {
				common = physical(path.resolve(g, cd));
			} catch {
				return dir;
			}
		} else if (g.split(path.sep).includes("modules") && aboveFirstDotGit(g) !== undefined) common = g;
		else return dir;
	}
	return (common.split(path.sep).includes("modules") && submoduleWithTtt(common, linked ? undefined : dir)) || (aboveFirstDotGit(common) ?? common);
}
const isDir = (p: string) => kindOf(p) === "dir";
/** `core.worktree` of a git folder: `config.worktree` first (extensions.worktreeConfig), then `config`. */
function worktreeOf(gitdir: string): string | undefined {
	for (const name of ["config.worktree", "config"]) {
		const m = /^\s*worktree\s*=\s*(.+?)\s*$/m.exec(readLine(path.join(gitdir, name)) ?? "");
		if (m) return path.resolve(gitdir, m[1]!);
	}
	return undefined;
}
/** The path a superproject's `.gitmodules` gives the submodule named `name`. */
function gitmodulesPath(superproject: string, name: string): string | undefined {
	const text = readLine(path.join(superproject, ".gitmodules"));
	if (!text) return undefined;
	let current: string | undefined;
	for (const line of text.split(/\r?\n/)) {
		const head = /^\s*\[submodule\s+"(.+)"\]\s*$/.exec(line);
		if (head) current = head[1];
		else if (current === name) {
			const m = /^\s*path\s*=\s*(.+?)\s*$/.exec(line);
			if (m) return path.resolve(superproject, m[1]!);
		}
	}
	return undefined;
}
/** The nearest submodule, innermost first, whose main checkout holds its own `.ttt/` (a separate ttt workspace keeps its own store); undefined maps to the superproject (Q2).
 * Each level's checkout is its `core.worktree`, else (for the innermost level, reached from its own checkout) `here`, else the path the enclosing checkout's `.gitmodules`
 * gives the module's name. A linked worktree passes no `here`: it maps to the module's main checkout, never to itself. */
function submoduleWithTtt(common: string, here: string | undefined): string | undefined {
	const segs = common.split(path.sep);
	const g = segs.indexOf(".git");
	if (g < 0 || segs[g + 1] !== "modules") return undefined;
	const marks: number[] = [];
	for (let j = g + 1; j < segs.length; j++) if (segs[j] === "modules") marks.push(j);
	let parent = segs.slice(0, g).join(path.sep) || path.sep;
	const checkouts: (string | undefined)[] = [];
	for (const [k, m] of marks.entries()) {
		const end = marks[k + 1] ?? segs.length;
		const gitdir = segs.slice(0, end).join(path.sep), name = segs.slice(m + 1, end).join("/");
		const innermost = k === marks.length - 1;
		const checkout = worktreeOf(gitdir) ?? (innermost ? here : undefined) ?? (parent ? gitmodulesPath(parent, name) : undefined);
		checkouts.push(checkout);
		parent = checkout ?? "";
	}
	for (const checkout of checkouts.reverse())
		if (checkout && isDir(path.join(checkout, ".ttt"))) {
			try {
				return physical(checkout);
			} catch {
				return checkout;
			}
		}
	return undefined;
}

/** sha256 of the root as 64 hex digits; its first 16 are sb's pool key. */
export const storeKey = (root: string): string => createHash("sha256").update(root).digest("hex");

const inside = (boundary: string, p: string) => {
	const rel = path.relative(boundary, p);
	return !rel || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`));
};
/** The store folder of a folder's project: `<configHome>/projects/<key>/work`. Refused inside the checkout when the root is a git checkout, as ttt refuses it. */
export function storeDirFor(folder: string, o: { env?: NodeJS.ProcessEnv; home?: string; platform?: NodeJS.Platform } = {}): { root: string; key: string; dir: string } {
	const { root, git } = projectRoot(folder);
	const key = storeKey(root);
	const home = configHome(o.platform, o.env, o.home);
	const dir = path.join(home, "projects", key, "work");
	if (git)
		for (const dest of [physical(home), physical(dir)])
			if (inside(root, dest)) throw new Error("The personal config directory must be outside the checkout (check TTT_CONFIG_HOME, XDG_CONFIG_HOME or APPDATA).");
	return { root, key, dir };
}
