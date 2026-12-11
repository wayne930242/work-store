import { randomBytes } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
/** Writes a temporary file, then links it as `file`; false when `file` exists. */
export function linkJson(file: string, value: unknown): boolean {
	ensureDir(dirname(file));
	const t = temp(file);
	try {
		writeFileSync(t, text(value), { mode: 0o600 });
		linkSync(t, file);
		return true;
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw e;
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
