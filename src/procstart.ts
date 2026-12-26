import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

export interface ProcStart {
	kind: "ps-lstart-utc";
	value: string;
}
/** The start reading in a lock's owner file. Internal: not exported from the package. */
export interface LockStart {
	kind: ProcStart["kind"] | "linux-boot-tick";
	value: string;
}
const ps = (pid: number): string =>
	String(execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 2000, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, LC_ALL: "C", TZ: "UTC" } }));
let own: { value: ProcStart | undefined } | undefined;
let ownLock: { value: LockStart | undefined } | undefined;
/** Internal: counts readings and replaces /proc for the tests; not exported from the package. */
export const procStartInternals = {
	reads: 0,
	readProc: (path: string): string => readFileSync(path, "utf8"),
	resetOwn() {
		own = undefined;
		ownLock = undefined;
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
/** A process's start time as text: `ps -o lstart=` in the C locale and UTC on macOS and Linux, nothing on Windows.
 * This process's own start is read once and kept. On Linux the text of one live process changes when the wall clock is corrected, so differing text does not prove a reused pid there; the locks use `lockStart`. */
export function procStart(pid: number): ProcStart | undefined {
	if (!Number.isSafeInteger(pid) || pid <= 0 || process.platform === "win32") return undefined;
	if (pid !== process.pid) return read(pid);
	if (!own) own = { value: read(pid) };
	return own.value;
}
/** `<boot id>:<start tick>` from /proc: the tick is field 22 of the stat, counted from the last `)` because the program name before it may hold spaces and parentheses. */
function readTick(pid: number): LockStart | undefined {
	procStartInternals.reads++;
	try {
		const boot = procStartInternals.readProc("/proc/sys/kernel/random/boot_id").trim();
		const stat = procStartInternals.readProc(`/proc/${pid}/stat`);
		const tick = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
		return boot && tick && /^\d+$/.test(tick) ? { kind: "linux-boot-tick", value: `${boot}:${tick}` } : undefined;
	} catch {
		return undefined;
	}
}
/** The one start reading every lock owner writes and every taker compares (spec §5): the boot id and start tick on Linux, which no clock correction moves, and `procStart` elsewhere.
 * An unreadable /proc gives undefined, never the `ps` text. This process's own start is kept once it has been read. */
export function lockStart(pid: number): LockStart | undefined {
	if (process.platform !== "linux") return procStart(pid);
	if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
	if (pid !== process.pid) return readTick(pid);
	if (!ownLock?.value) ownLock = { value: readTick(pid) };
	return ownLock.value;
}
