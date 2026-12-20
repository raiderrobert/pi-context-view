import type { ContextEvent, ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

import { type ConfigLoadResult, ConfigStore, writeConfigDefaults } from "./config.ts";
import {
	parseContextCommand,
	reportCommandMessage,
	reportCompactionInProgress,
	reportConfigDefaults,
	reportIconStyleSave,
	reportViewUnavailable,
	type RequestSnapshotResult,
	resolveRequestSnapshot,
} from "./command.ts";
import { SnapshotBuilder } from "./capture/builder.ts";
import { createCaptureHandlers } from "./capture/register.ts";
import { CompactionState } from "./compaction.ts";
import { buildFallbackInjectionsSnapshot, buildInjectionsSnapshot } from "./injections.ts";
import { resolveNextRequestModel } from "./model-identity.ts";
import { ProbeFilter, restoreProbeIdentities } from "./probe/filter.ts";
import { createSilentProbeHandlers, SilentProbe } from "./probe/silent-probe.ts";
import { ProbeTrigger } from "./probe/trigger.ts";
import { createProbeView } from "./probe/view.ts";
import { applyRequestSnapshot } from "./projection.ts";
import { collectPromptSources } from "./prompt-additions.ts";
import { buildUsageSnapshot } from "./replay.ts";
import { readAutoCompactReserveTokens } from "./settings.ts";
import { SnapshotStore } from "./snapshot.ts";
import { type InjectionsViewInput, showInjectionsView } from "./ui/injections-view.ts";
import { showUsageView, type UsageViewInput } from "./ui/usage-view.ts";
import { InjectionsWebCard, PI_WEB_CLAIM_UI_EVENT, UsageWebCard, type WebCardClaim } from "./ui/web-card.ts";
import { computeUsage, toReportedUsage } from "./usage.ts";

export function createRuntime(pi: ExtensionAPI, snapshots = new SnapshotStore(), configStore = new ConfigStore()) {
	const probeFilter = new ProbeFilter();
	const probe = new SilentProbe(probeFilter);
	const probeView = createProbeView(probeFilter, probe);
	const compaction = new CompactionState();
	const trigger = new ProbeTrigger({ pi, probe, snapshots, compaction });
	// Pi Web draws a claimed view with its card (ui/web-card.ts); other hosts have no listener
	const claimWebCard = (claim: WebCardClaim) => pi.events.emit(PI_WEB_CLAIM_UI_EVENT, claim);

	/**
	 * Open Injections on the latest request snapshot, or on the pi-native fallback
	 * without one. Resolves `false` when the host showed no view.
	 */
	async function openInjections(
		ctx: ExtensionCommandContext,
		latest: RequestSnapshotResult,
		loadedConfig: ConfigLoadResult,
	): Promise<boolean> {
		if (latest.type !== "snapshot") {
			return showInjections(ctx, {
				snapshot: buildFallbackInjectionsSnapshot({
					systemPrompt: ctx.getSystemPrompt(),
					options: ctx.getSystemPromptOptions(),
					allTools: pi.getAllTools(),
					activeToolNames: pi.getActiveTools(),
					promptSources: collectPromptSources(pi.getAllTools(), pi.getCommands()),
				}),
				requestMissing: latest.type === "missing",
				probingDisabled: latest.type === "unprobed",
				notices: loadedConfig.warnings,
			});
		}

		const snapshot = latest.snapshot;

		return showInjections(ctx, {
			snapshot: buildInjectionsSnapshot({
				snapshot,
				entries: ctx.sessionManager.getEntries(),
				filterMessages: (messages) => probeView.filterMessages(messages),
				options: ctx.getSystemPromptOptions(),
				allTools: pi.getAllTools(),
				promptSources: collectPromptSources(pi.getAllTools(), pi.getCommands()),
				systemPrompt: ctx.getSystemPrompt(),
				activeToolNames: pi.getActiveTools(),
			}),
			probe: snapshot.origin === "synthetic-probe",
			guard: snapshot.guard,
			notices: loadedConfig.warnings,
		});
	}

	/** Open Injections, offering Pi Web its card. */
	function showInjections(ctx: ExtensionCommandContext, input: InjectionsViewInput): Promise<boolean> {
		return showInjectionsView(ctx, input, (theme) => claimWebCard(new InjectionsWebCard(input, theme).claim()));
	}

	/**
	 * Open Usage on the current branch with the latest request snapshot's changes
	 * applied. Resolves `false` when the host showed no view.
	 */
	async function openUsage(
		ctx: ExtensionCommandContext,
		latest: RequestSnapshotResult,
		loadedConfig: ConfigLoadResult,
	): Promise<boolean> {
		const { messages, branchMessages, systemChanges, forcedPrompt } = applyRequestSnapshot({
			snapshot: latest.type === "snapshot" ? latest.snapshot : undefined,
			entries: ctx.sessionManager.getEntries(),
			leafId: ctx.sessionManager.getLeafId(),
			filterMessages: (projected) => probeView.filterMessages(projected),
		});
		const current = buildUsageSnapshot({
			messages,
			systemChanges,
			forcedPrompt,
			systemPrompt: ctx.getSystemPrompt(),
			options: ctx.getSystemPromptOptions(),
			allTools: pi.getAllTools(),
			activeToolNames: pi.getActiveTools(),
			promptSources: collectPromptSources(pi.getAllTools(), pi.getCommands()),
		});

		const input: UsageViewInput = {
			usage: computeUsage({
				snapshot: current,
				messages,
				reported: toReportedUsage(ctx.getContextUsage()),
				modelLabel: ctx.model?.id,
				// Pi's routed-model lookup reads its session messages, not the request's changes
				nextRequestModel: resolveNextRequestModel(ctx.model, branchMessages),
				autoCompactReserveTokens: readAutoCompactReserveTokens(pi, ctx.model),
			}),
			probingDisabled: latest.type === "unprobed",
			// Reported inside the view: a notification would stay hidden behind the fullscreen overlay
			notices: loadedConfig.warnings,
			categoryColors: loadedConfig.config.categoryColors,
			mapSize: loadedConfig.config.mapSize,
			iconStyles: loadedConfig.config.iconStyles,
			iconStyleName: loadedConfig.config.iconStyleName,
			onIconStyleChange: (name) => configStore.selectIconStyle(name),
		};
		const opened = await showUsageView(ctx, input, (theme) => claimWebCard(new UsageWebCard(input, theme).claim()));
		// One write per view, however many styles the user cycled through
		reportIconStyleSave(ctx, configStore.flush());

		return opened;
	}

	async function commandHandler(args: string, ctx: ExtensionCommandContext) {
		const command = parseContextCommand(args);
		if (command.type === "invalid") {
			reportCommandMessage(ctx, command.message, "error");
			return;
		}
		// Writing the defaults needs no UI, so it stays available in every run mode
		if (command.type === "config") {
			reportConfigDefaults(ctx, writeConfigDefaults());
			return;
		}
		// Pi's mode says nothing about hosts that render custom components outside
		// its TUI; without any UI, no view can open
		if (!ctx.hasUI) {
			reportViewUnavailable(ctx, command.view);
			return;
		}
		if (compaction.isActive) {
			reportCompactionInProgress(ctx, command.view);
			return;
		}

		// Loaded only when a view opens: the factory also runs where no view can
		const loadedConfig = configStore.load();
		const latest = await resolveRequestSnapshot(snapshots, trigger, ctx, loadedConfig.config.autoProbing);
		// Compaction can start while waiting for idle; refuse instead of showing its fallback
		if (compaction.isActive) {
			reportCompactionInProgress(ctx, command.view);
			return;
		}

		const opened = command.view === "injections"
			? await openInjections(ctx, latest, loadedConfig)
			: await openUsage(ctx, latest, loadedConfig);
		// Pi's RPC mode has a UI but returns from `custom()` without calling the factory
		if (!opened)
			reportViewUnavailable(ctx, command.view);
	}

	const capture = createCaptureHandlers(pi, probeView, new SnapshotBuilder(snapshots));
	const silent = createSilentProbeHandlers(pi, probe);

	return {
		commandHandler,
		compaction,
		capture,
		silent,
		start(session: ExtensionCommandContext["sessionManager"]) {
			compaction.finish();
			restoreProbeIdentities(probeFilter, session);
		},
		filter(messages: ContextEvent["messages"]) {
			const filtered = probeFilter.filterMessages(messages);
			return messages === filtered ? undefined : { messages: filtered };
		},
		shutdown() {
			silent.session_shutdown();
			capture.session_shutdown();
			compaction.finish();
			configStore.flush();
			snapshots.clear();
		},
	};
}
