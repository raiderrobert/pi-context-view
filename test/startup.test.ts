import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test("registration and idle sessions load neither Pi runtime packages nor the context runtime", () => {
	const result = spawnSync(process.execPath, ["--input-type=module", "--eval", `
		import assert from "node:assert/strict";
		import { registerHooks } from "node:module";

		const loaded = [];
		registerHooks({
			load(url, context, nextLoad) {
				if (/@earendil-works\\/pi-(coding-agent|tui|ai)\\//.test(url) ||
					/\\/src\\/(runtime|config|settings|compaction|injections|projection|capture|probe|ui)[./]/.test(url))
					loaded.push(url);
				return nextLoad(url, context);
			},
		});
		const { default: register } = await import("./src/index.ts");
		const handlers = new Map();
		let command;
		register({
			on(name, handler) {
				handlers.set(name, [...handlers.get(name) ?? [], handler]);
			},
			registerCommand(name, definition) {
				assert.equal(name, "context");
				command = definition;
			},
		});
		assert.ok(command.getArgumentCompletions("us")?.length);
		for (const type of ["session_start", "input", "session_before_compact", "session_compact", "session_shutdown"]) {
			for (const handler of handlers.get(type) ?? [])
				await handler({ type, signal: new AbortController().signal }, { sessionManager: { getEntries: () => [] } });
		}
		assert.deepEqual(loaded, []);
	`], { cwd: new URL("../", import.meta.url), encoding: "utf8" });
	assert.equal(result.status, 0, result.stderr);
});
