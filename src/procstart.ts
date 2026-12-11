import { execFileSync } from "node:child_process";

export interface ProcStart {
	kind: "ps-lstart-utc";
	value: string;
}
const ps = (pid: number): string =>
	String(execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 2000, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, LC_ALL: "C", TZ: "UTC" } }));
let own: { value: ProcStart | undefined } | undefined;
/** Internal: counts readings for the tests; not exported from the package. */
export const procStartInternals = {
	reads: 0,
	resetOwn() {
		own = undefined;
	},
};
function read(pid: number): ProcStart | undefined {
	procStartInternals.reads++;
	try {
		const value = ps(pid).trim();
		return value ? { kind: "ps-lstart-utc", value } : undefined;
	} catch {
		return undefined;
	}
}
/** A process's start time, the one reading every writer uses (spec §5): `ps -o lstart=` in the C locale and UTC on macOS and Linux, nothing on Windows.
 * This process's own start is read once and kept. */
export function procStart(pid: number): ProcStart | undefined {
	if (!Number.isSafeInteger(pid) || pid <= 0 || process.platform === "win32") return undefined;
	if (pid !== process.pid) return read(pid);
	if (!own) own = { value: read(pid) };
	return own.value;
}
