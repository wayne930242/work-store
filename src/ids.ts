// Ids and links (spec §7). Pure: no `node:` import.
import type { StoreInfo, WorkRecord } from "./schema.js";
import { refuse, type Refusal } from "./timeblock.js";

export type LinkKind = "car" | "train" | "ticket" | "release" | "todo" | "item";
export interface Link {
	kind: LinkKind;
	ref: string;
}
const GRAMMAR: Record<LinkKind, RegExp> = {
	car: /^[0-9a-f]{7,40}$/,
	train: /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/,
	ticket: /^[A-Za-z0-9_#./-]{1,40}$/,
	release: /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+@[A-Za-z0-9._+-]+$/,
	todo: /^(?:[0-9a-f]{8}#[1-9][0-9]*|t_[a-z2-7]{10})$/,
	item: /^p_[a-z2-7]{10}$/,
};
/** One `kind:ref` token, or undefined when the kind is unknown or the ref breaks its grammar. */
export function parseLink(token: string): Link | undefined {
	const i = token.indexOf(":");
	if (i < 1) return undefined;
	const kind = token.slice(0, i) as LinkKind, ref = token.slice(i + 1);
	const g = GRAMMAR[kind];
	return g && g.test(ref) ? { kind, ref } : undefined;
}

export type BareRef = { kind: "item"; uid: string } | { kind: "ticket"; id: string } | { kind: "local"; alias: string; uid?: string } | { kind: "unknown"; input: string };
const UID = /^p_[a-z2-7]{10}$/;
const KEYED = /^([A-Za-z][A-Za-z0-9]*)-([1-9][0-9]*)$/;
/** What a typed id names (spec §7). `aliases` is the alias → uid index from `list()`, holding both aliases and old aliases. */
export function resolveBare(input: string, info: StoreInfo, aliases: ReadonlyMap<string, string>): BareRef {
	const s = input.trim();
	/** Aliases are upper case; a typed one matches in any case. */
	const find = (a: string): [string, string] | undefined => {
		const exact = aliases.get(a);
		if (exact) return [a, exact];
		const up = a.toUpperCase();
		for (const [k, v] of aliases) if (k.toUpperCase() === up) return [k, v];
		return undefined;
	};
	const local = (a: string): BareRef => {
		const hit = find(a);
		return hit ? { kind: "local", alias: hit[0], uid: hit[1] } : { kind: "local", alias: a };
	};
	if (s.startsWith("item:")) return UID.test(s.slice(5)) ? { kind: "item", uid: s.slice(5) } : { kind: "unknown", input };
	if (s.startsWith("ticket:")) return s.length > 7 ? { kind: "ticket", id: s.slice(7) } : { kind: "unknown", input };
	if (s.startsWith("local:")) return local(s.slice(6));
	if (UID.test(s)) return { kind: "item", uid: s };
	const remote = info.remoteKeys;
	if (/^[1-9][0-9]*$/.test(s)) {
		if (remote.length) return { kind: "ticket", id: `${remote[0]}-${s}` };
		return local(`${info.prefix}-${s}`);
	}
	const m = KEYED.exec(s);
	if (m) {
		const key = m[1]!.toUpperCase();
		const rk = remote.find((k) => k.toUpperCase() === key);
		if (rk) return { kind: "ticket", id: `${rk}-${m[2]}` };
	}
	if (find(s)) return local(s);
	if (m && m[1]!.toUpperCase() === info.prefix) return local(`${info.prefix}-${m[2]}`);
	return { kind: "unknown", input };
}

/** Refuses a close, handoff or bind across sources: a record bound to another source or a target outside the binding, or a bind with no binding set. */
export function refuseCrossSource(r: WorkRecord, info: StoreInfo, op: "close" | "handoff" | "bind"): Refusal | undefined {
	const b = info.binding;
	if (!r.remote) return op === "bind" ? refuse("binding", "nothing to bind: the record has no remote") : undefined;
	if (!b) return refuse("binding", `no binding is set, so ${r.remote.source} ${r.remote.id} cannot be ${op === "bind" ? "bound" : op === "close" ? "closed" : "handed off"}`);
	if (r.remote.source !== b.source) return refuse("cross-source", `${r.remote.id} is a ${r.remote.source} ticket and this workspace is bound to ${b.source}`);
	if (!b.targets.includes(r.remote.target)) return refuse("cross-source", `${r.remote.target} is not one of the binding's targets (${b.targets.join(", ")})`);
	return undefined;
}
