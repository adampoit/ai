import {
	CONFIG_DIR_NAME,
	getAgentDir,
	type CompactOptions,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Four minutes remains the fallback for providers without a known cache window.
const DEFAULT_IDLE_MINUTES = 4;
const DEFAULT_PROVIDER_IDLE_MINUTES: Readonly<Record<string, number>> = {
	// GitHub documents a one-hour window for most Copilot models.
	"github-copilot": 50,
	// Newer OpenAI models use a 30-minute cache window by default. Codex uses
	// a separate ChatGPT backend, but shares this experimental timeout.
	openai: 25,
	"openai-codex": 25,
	// OpenCode's documented warming interval is four minutes; Go's cache TTL is
	// not published, so keep the conservative fallback for this pilot.
	"opencode-go": 4,
};
const DEFAULT_MIN_CONTEXT_TOKENS = 20_000;
const MAX_IDLE_MINUTES = 24 * 60;
const MINUTE_MS = 60_000;

type IdleCompactionSettings = {
	enabled: boolean;
	idleMinutes: number;
	providerIdleMinutes: Record<string, number>;
	minContextTokens: number;
};

type IdleCompactionOverride = {
	enabled?: boolean;
	idleMinutes?: number;
	providerIdleMinutes?: Record<string, number>;
	minContextTokens?: number;
};

type JsonObject = Record<string, unknown>;

function isRecord(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readSettings(path: string): JsonObject {
	try {
		const value: unknown = JSON.parse(readFileSync(path, "utf8"));
		return isRecord(value) ? value : {};
	} catch {
		return {};
	}
}

function readProviderIdleMinutes(value: unknown): Record<string, number> {
	if (!isRecord(value)) return {};

	const overrides: Record<string, number> = {};
	for (const [provider, minutes] of Object.entries(value)) {
		if (
			provider.length > 0 &&
			typeof minutes === "number" &&
			Number.isFinite(minutes) &&
			minutes > 0
		) {
			overrides[provider] = Math.min(minutes, MAX_IDLE_MINUTES);
		}
	}
	return overrides;
}

function readOverride(value: unknown): IdleCompactionOverride {
	if (typeof value === "boolean") return { enabled: value };
	if (!isRecord(value)) return {};

	const override: IdleCompactionOverride = {};
	if (typeof value.enabled === "boolean") override.enabled = value.enabled;
	if (typeof value.idleMinutes === "number")
		override.idleMinutes = value.idleMinutes;
	override.providerIdleMinutes = readProviderIdleMinutes(
		value.providerIdleMinutes,
	);
	if (typeof value.minContextTokens === "number")
		override.minContextTokens = value.minContextTokens;
	return override;
}

function readKeepRecentTokens(settings: JsonObject): number | undefined {
	const compaction = settings.compaction;
	if (!isRecord(compaction)) return undefined;
	const value = compaction.keepRecentTokens;
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? value
		: undefined;
}

function positiveOrDefault(
	value: number | undefined,
	fallback: number,
): number {
	return value !== undefined && Number.isFinite(value) && value > 0
		? Math.min(value, MAX_IDLE_MINUTES)
		: fallback;
}

function nonNegativeOrDefault(
	value: number | undefined,
	fallback: number,
): number {
	return value !== undefined && Number.isFinite(value) && value >= 0
		? value
		: fallback;
}

function loadSettings(ctx: ExtensionContext): IdleCompactionSettings {
	const globalSettings = readSettings(join(getAgentDir(), "settings.json"));
	const projectSettings = ctx.isProjectTrusted()
		? readSettings(join(ctx.cwd, CONFIG_DIR_NAME, "settings.json"))
		: {};
	const globalOverride = readOverride(globalSettings.idleCompaction);
	const projectOverride = readOverride(projectSettings.idleCompaction);
	const merged = { ...globalOverride, ...projectOverride };
	const keepRecentTokens =
		readKeepRecentTokens(projectSettings) ??
		readKeepRecentTokens(globalSettings) ??
		DEFAULT_MIN_CONTEXT_TOKENS;

	return {
		enabled: merged.enabled ?? true,
		idleMinutes: positiveOrDefault(
			merged.idleMinutes,
			DEFAULT_IDLE_MINUTES,
		),
		providerIdleMinutes: {
			...DEFAULT_PROVIDER_IDLE_MINUTES,
			...globalOverride.providerIdleMinutes,
			...projectOverride.providerIdleMinutes,
		},
		minContextTokens: nonNegativeOrDefault(
			merged.minContextTokens,
			keepRecentTokens,
		),
	};
}

function getIdleMinutes(
	ctx: ExtensionContext,
	settings: IdleCompactionSettings,
): number {
	return (
		settings.providerIdleMinutes[ctx.model?.provider ?? ""] ??
		settings.idleMinutes
	);
}

function hasEditorDraft(ctx: ExtensionContext): boolean {
	if (ctx.mode !== "tui") return false;
	try {
		return ctx.ui.getEditorText().trim().length > 0;
	} catch {
		// Do not compact if the editor cannot be inspected safely.
		return true;
	}
}

function hasCompactionCandidate(
	ctx: ExtensionContext,
	settings: IdleCompactionSettings,
): boolean {
	const branch = ctx.sessionManager.getBranch();
	if (branch.length === 0 || branch.at(-1)?.type === "compaction")
		return false;
	if (!branch.some((entry) => entry.type === "message")) return false;

	const usage = ctx.getContextUsage();
	return (
		usage !== undefined &&
		usage.tokens !== null &&
		usage.tokens >= settings.minContextTokens
	);
}

function notify(
	ctx: ExtensionContext,
	message: string,
	level: "info" | "error",
): void {
	try {
		if (ctx.hasUI) ctx.ui.notify(`[idle-compaction] ${message}`, level);
	} catch {
		// Notifications are best-effort and must not affect compaction.
	}
}

export default function (pi: ExtensionAPI) {
	let currentSessionManager: ExtensionContext["sessionManager"] | undefined;
	let sessionGeneration = 0;
	let settings: IdleCompactionSettings | undefined;
	let idleTimer: ReturnType<typeof setTimeout> | undefined;
	let activityVersion = 0;
	let lastCompactionActivityVersion = -1;
	let compactionInFlight = false;
	let compactionStartActivityVersion: number | undefined;
	let idleCompactionInFlight = false;

	function isCurrentSession(ctx: ExtensionContext): boolean {
		if (currentSessionManager === undefined) return false;
		try {
			return ctx.sessionManager === currentSessionManager;
		} catch {
			return false;
		}
	}

	function isCurrent(ctx: ExtensionContext, generation: number): boolean {
		return sessionGeneration === generation && isCurrentSession(ctx);
	}

	function clearIdleTimer(): void {
		if (idleTimer !== undefined) clearTimeout(idleTimer);
		idleTimer = undefined;
	}

	function noteActivity(ctx: ExtensionContext): void {
		if (!isCurrentSession(ctx)) return;
		activityVersion++;
		clearIdleTimer();
	}

	function armIdleTimer(ctx: ExtensionContext, generation: number): void {
		const currentSettings = settings;
		if (
			!isCurrent(ctx, generation) ||
			!currentSettings?.enabled ||
			idleTimer !== undefined ||
			compactionInFlight ||
			idleCompactionInFlight ||
			activityVersion <= lastCompactionActivityVersion ||
			!ctx.isIdle() ||
			ctx.hasPendingMessages() ||
			!hasCompactionCandidate(ctx, currentSettings)
		)
			return;

		const scheduledActivityVersion = activityVersion;
		const delay = Math.max(
			1,
			Math.round(getIdleMinutes(ctx, currentSettings) * MINUTE_MS),
		);
		idleTimer = setTimeout(() => {
			idleTimer = undefined;
			if (!isCurrent(ctx, generation)) return;
			if (activityVersion !== scheduledActivityVersion) return;
			if (!settings?.enabled) return;
			if (!ctx.isIdle() || ctx.hasPendingMessages()) return;

			if (hasEditorDraft(ctx)) {
				armIdleTimer(ctx, generation);
				return;
			}

			if (!hasCompactionCandidate(ctx, settings)) {
				lastCompactionActivityVersion = scheduledActivityVersion;
				return;
			}

			compactionInFlight = true;
			idleCompactionInFlight = true;
			compactionStartActivityVersion = scheduledActivityVersion;
			lastCompactionActivityVersion = scheduledActivityVersion;
			notify(
				ctx,
				"compacting the idle session before the prompt cache expires",
				"info",
			);

			const finish = (error?: Error) => {
				if (!isCurrent(ctx, generation)) return;
				compactionInFlight = false;
				idleCompactionInFlight = false;
				if (
					compactionStartActivityVersion === scheduledActivityVersion
				) {
					compactionStartActivityVersion = undefined;
				}
				if (error) {
					notify(
						ctx,
						`idle compaction failed: ${error.message}`,
						"error",
					);
				} else {
					notify(ctx, "idle compaction completed", "info");
				}
				if (activityVersion > scheduledActivityVersion)
					armIdleTimer(ctx, generation);
			};

			try {
				const options: CompactOptions = {
					onComplete: () => finish(),
					onError: (error) => finish(error),
				};
				ctx.compact(options);
			} catch (error) {
				finish(
					error instanceof Error ? error : new Error(String(error)),
				);
			}
		}, delay);
		idleTimer.unref?.();
	}

	pi.on("session_start", (_event, ctx) => {
		clearIdleTimer();
		sessionGeneration++;
		const generation = sessionGeneration;
		currentSessionManager = ctx.sessionManager;
		settings = loadSettings(ctx);
		activityVersion = 0;
		lastCompactionActivityVersion =
			ctx.sessionManager.getBranch().at(-1)?.type === "compaction"
				? 0
				: -1;
		compactionInFlight = false;
		compactionStartActivityVersion = undefined;
		idleCompactionInFlight = false;

		armIdleTimer(ctx, generation);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		if (!isCurrentSession(ctx)) return;
		clearIdleTimer();
		sessionGeneration++;
		currentSessionManager = undefined;
		settings = undefined;
		compactionInFlight = false;
		compactionStartActivityVersion = undefined;
		idleCompactionInFlight = false;
	});

	pi.on("input", (_event, ctx) => noteActivity(ctx));
	pi.on("agent_start", (_event, ctx) => noteActivity(ctx));
	pi.on("user_bash", (_event, ctx) => noteActivity(ctx));

	pi.on("model_select", (_event, ctx) => {
		noteActivity(ctx);
		if (isCurrentSession(ctx)) armIdleTimer(ctx, sessionGeneration);
	});

	pi.on("session_tree", (_event, ctx) => {
		noteActivity(ctx);
		if (isCurrentSession(ctx)) armIdleTimer(ctx, sessionGeneration);
	});

	pi.on("session_before_compact", (_event, ctx) => {
		if (!isCurrentSession(ctx)) return;
		clearIdleTimer();
		compactionInFlight = true;
		if (compactionStartActivityVersion === undefined)
			compactionStartActivityVersion = activityVersion;
		lastCompactionActivityVersion = Math.max(
			lastCompactionActivityVersion,
			compactionStartActivityVersion,
		);
	});

	pi.on("session_compact", (_event, ctx) => {
		if (!isCurrentSession(ctx)) return;
		compactionInFlight = false;
		compactionStartActivityVersion = undefined;
	});

	pi.on("agent_settled", (_event, ctx) => {
		if (!isCurrentSession(ctx)) return;
		if (compactionInFlight && !idleCompactionInFlight) {
			compactionInFlight = false;
			compactionStartActivityVersion = undefined;
		}
		armIdleTimer(ctx, sessionGeneration);
	});
}
