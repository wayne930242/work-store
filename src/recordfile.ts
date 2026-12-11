import { readFileSync } from "node:fs";
import { isBad, validate, type WorkRecord } from "./schema.js";

export type Read = { rec: WorkRecord } | { bad: string } | undefined;
/** One record file: undefined when absent, `bad` when it fails JSON, is newer than v1, fails `validate`, or names another uid. */
export function readRecordFile(file: string, uid: string): Read {
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		return { bad: `unreadable: ${(e as NodeJS.ErrnoException).code ?? String(e)}` };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { bad: "not JSON" };
	}
	const v = validate(parsed);
	if (isBad(v)) return { bad: v.bad };
	if (v.uid !== uid) return { bad: `uid ${v.uid} differs from the file name` };
	return { rec: v };
}

