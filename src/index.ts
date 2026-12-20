import { readFileSync, realpathSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { CONTEXT_COMMAND_DESCRIPTION, getContextArgumentCompletions, reportUnsupportedPi } from "./command.ts";
import type { ConfigStore } from "./config.ts";
import { isSupportedPiVersion } from "./pi-version.ts";
import type { createRuntime } from "./runtime.ts";
import type { SnapshotStore } from "./snapshot.ts";

type Runtime = ReturnType<typeof createRuntime>;

function cliVersion(): string | undefined {
	try {
		const cli = realpathSync(process.argv[1]);
		if (basename(cli) !== "cli.js")
			return undefined;
		const path = findPackageJSON(pathToFileURL(cli));
		if (!path)
			return undefined;
		const manifest = JSON.parse(readFileSync(path, "utf8"));
		if (manifest.name === "@earendil-works/pi-coding-agent" && typeof manifest.version === "string")
			return manifest.version;
	} catch {
		return undefined;
	}
}

export default function register(pi: ExtensionAPI, snapshots?: SnapshotStore, configStore?: ConfigStore) {
	const version = cliVersion();
	let session: ExtensionContext["sessionManager"] | undefined;
	let compacting: AbortSignal | undefined;
	let runtime: Runtime | undefined;
	let loading: Promise<Runtime | string> | undefined;

	async function activate() {
		const current = version ?? (await import("@earendil-works/pi-coding-agent")).VERSION;
		if (!isSupportedPiVersion(current))
			return current;
		const { createRuntime } = await import("./runtime.ts");
		const instance = createRuntime(pi, snapshots, configStore);
		if (session)
			instance.start(session);
		if (compacting)
			instance.compaction.begin(compacting);
		session = undefined;
		compacting = undefined;
		runtime = instance;
		return instance;
	}

	function load() {
		return loading ??= activate();
	}

	pi.registerCommand("context", {
		description: CONTEXT_COMMAND_DESCRIPTION,
		getArgumentCompletions: getContextArgumentCompletions,
		handler: async (args, ctx) => {
			const active = await load();
			if (typeof active === "string")
				return reportUnsupportedPi(ctx, active);
			return active.commandHandler(args, ctx);
		},
	});
	if (version && !isSupportedPiVersion(version))
		return;

	pi.on("session_start", (_event, ctx) => {
		compacting = undefined;
		if (runtime)
			runtime.start(ctx.sessionManager);
		else
			session = ctx.sessionManager;
	});
	pi.on("session_before_compact", ({ signal }) => {
		if (runtime)
			runtime.compaction.begin(signal);
		else
			compacting = signal;
	});
	function finishCompaction() {
		compacting = undefined;
		runtime?.compaction.finish();
	}
	pi.on("session_compact", finishCompaction);
	pi.on("session_compact_failed", finishCompaction);
	pi.on("session_shutdown", async () => {
		session = undefined;
		compacting = undefined;
		if (loading)
			await loading;
		runtime?.shutdown();
	});

	pi.on("input", (event) => runtime?.silent.input(event));
	pi.on("before_agent_start", async (event, ctx) => {
		await load();
		runtime?.silent.before_agent_start(event, ctx);
		runtime?.capture.before_agent_start(event);
	});
	pi.on("turn_start", (event, ctx) => runtime?.silent.turn_start(event, ctx));
	pi.on("context_with_system", async (event) => {
		await load();
		return runtime?.filter(event.messages);
	});
	pi.on("context_with_system", (event, ctx) => runtime?.capture.context_with_system(event, ctx));
	pi.on("cache_warming_decision", () => runtime?.capture.cache_warming_decision());
	pi.on("before_provider_request", (event) => runtime?.capture.before_provider_request(event));
	pi.on("message_start", (event, ctx) => {
		runtime?.silent.message_start(event);
		runtime?.capture.message_start(event, ctx);
	});
	pi.on("message_end", (event) => runtime?.silent.message_end(event));
	pi.on("message_end", (event, ctx) => runtime?.capture.message_end(event, ctx));
	pi.on("turn_end", (event) => runtime?.silent.turn_end(event));
	pi.on("agent_settled", (event, ctx) => {
		runtime?.silent.agent_settled(event, ctx);
		runtime?.capture.agent_settled();
	});
}
