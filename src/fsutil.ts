import { randomBytes } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const ensureDir = (dir: string) => mkdirSync(dir, { recursive: true, mode: 0o700 });
const temp = (file: string) => `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
const text = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/** Writes a temporary file, then renames it over `file`. */
export function putJson(file: string, value: unknown): void {
	ensureDir(dirname(file));
	const t = temp(file);
	try {
		writeFileSync(t, text(value), { mode: 0o600 });
		renameSync(t, file);
	} catch (e) {
		rmSync(t, { force: true });
		throw e;
	}
}
/** A dangling symlink also occupies the name. Only ENOENT means it is free. */
export function hasEntry(file: string): boolean {
	try {
		lstatSync(file);
		return true;
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw e;
	}
}
// Linux reports missing hard links as EPERM on exFAT and FUSE, and ENOSYS on some SMB mounts.
const NO_HARD_LINK = new Set(["EOPNOTSUPP", "ENOTSUP", "EPERM", "ENOSYS"]);
/** Caller holds the uid lock. Publish a whole record, or return false if the name is taken. */
export function createJsonLocked(file: string, value: unknown): boolean {
	ensureDir(dirname(file));
	const t = temp(file);
	try {
		writeFileSync(t, text(value), { mode: 0o600 });
		try {
			linkSync(t, file);
		} catch (e) {
			const code = (e as NodeJS.ErrnoException).code;
			if (code === "EEXIST") return false;
			if (!NO_HARD_LINK.has(code ?? "")) throw e;
			// Unlike link, rename can replace a file. All writers must honor the uid lock
			// between this last check (after the before hook) and the same-directory rename.
			if (hasEntry(file)) return false;
			renameSync(t, file);
		}
		return true;
	} finally {
		rmSync(t, { force: true });
	}
}
/** The parsed file, or undefined when it does not exist. */
export function readJsonIfAny(file: string): unknown {
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw e;
	}
	return JSON.parse(raw);
}
