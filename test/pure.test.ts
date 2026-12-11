import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const dist = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "dist");
/** Every module the entry reaches through its static and dynamic imports, and every bare specifier among them. */
function reach(entry: string) {
	const seen = new Set<string>(), bare = new Set<string>();
	const walk = (file: string) => {
		if (seen.has(file)) return;
		seen.add(file);
		const src = readFileSync(file, "utf8");
		for (const m of src.matchAll(/(?:import|export)\s[^;]*?from\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|import\s*["']([^"']+)["']/g)) {
			const spec = m[1] ?? m[2] ?? m[3]!;
			if (spec.startsWith(".")) walk(resolve(dirname(file), spec));
			else bare.add(spec);
		}
	};
	walk(entry);
	return { seen, bare };
}

test("the ./rules entry, followed through its imports in dist/, reaches no node: module", () => {
	const entry = join(dist, "rules.js");
	assert.ok(existsSync(entry), "dist/rules.js is built");
	const { seen, bare } = reach(entry);
	assert.ok(seen.size >= 6, `followed ${seen.size} modules`);
	assert.deepEqual([...bare], []);
	for (const f of seen) assert.doesNotMatch(readFileSync(f, "utf8"), /process\.|require\(/, f);
});

test("the . entry does reach node: modules (the walker sees them)", () => {
	const { bare } = reach(join(dist, "index.js"));
	assert.ok([...bare].some((s) => s.startsWith("node:")));
});
