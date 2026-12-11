/** A lock stayed held past the wait: try again. `path` names the lock folder, so a person can remove one left by a reused pid. */
export class StoreBusy extends Error {
	readonly path: string;
	constructor(path: string, detail: string) {
		super(`${path} is held${detail ? ` ${detail}` : ""}; try again`);
		this.name = "StoreBusy";
		this.path = path;
	}
}
/** A transact changed fields its writer does not own; nothing was written. */
export class OwnershipError extends Error {
	readonly fields: string[];
	constructor(writer: string, fields: string[], where?: string) {
		super(`${where ? `${where}: ` : ""}${writer} may not change ${fields.join(", ")}`);
		this.name = "OwnershipError";
		this.fields = fields;
	}
}
/** A record file that fails to parse or validate, or is newer than this reader: never written over. */
export class BadRecordError extends Error {
	readonly file: string;
	constructor(file: string, reason: string) {
		super(`${file}: ${reason}`);
		this.name = "BadRecordError";
		this.file = file;
	}
}
/** A store operation refused for a named reason (an existing uid, a prefix equal to a remote key, an invalid record). */
export class StoreRefused extends Error {
	constructor(message: string) {
		super(message);
		this.name = "StoreRefused";
	}
}
/** A `transactSteps` op refused; nothing was written. `step` counts from 1. */
export class StepRefused extends StoreRefused {
	readonly step: number;
	readonly refusal: { code: string; reason: string };
	constructor(step: number, refusal: { code: string; reason: string }) {
		super(`step ${step} refused (${refusal.code}): ${refusal.reason}`);
		this.name = "StepRefused";
		this.step = step;
		this.refusal = refusal;
	}
}
