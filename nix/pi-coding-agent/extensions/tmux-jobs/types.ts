import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";

export const STATE_VERSION = 2;
export const DEFAULT_WAIT_SECONDS = 60 * 60;
export const MAX_WAIT_SECONDS = 7 * 24 * 60 * 60;
export const DEFAULT_OUTPUT_LINES = 200;
export const MAX_OUTPUT_LINES = 500;
export const OUTPUT_READ_BYTES = 48 * 1024;
export const MAX_DURABLE_OUTPUT_BYTES = 1024 * 1024;
export const SHELL_START_TIMEOUT_MS = 10_000;
export const OUTPUT_MARKER_TIMEOUT_MS = 1_000;
export const OWNER_CHECK_INTERVAL_MS = 2_000;
export const OUTPUT_MARKER_OSC = 7770;
export const COMMAND_START_TIMEOUT_MS = 10_000;
export const WATCH_STATUS_KEY = "tmux-jobs";
export const WATCH_WIDGET_KEY = "tmux-jobs-watch";
export const TMUX_JOB_WATCH_STATE_EVENT = "tmux-jobs:watch-state";
export const JOB_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const runtimeTokenSymbol = Symbol.for("pi.tmux-jobs.runtime-token");
export const globalRuntime = globalThis as typeof globalThis & {
	[runtimeTokenSymbol]?: string;
};
export const RUNTIME_TOKEN = (globalRuntime[runtimeTokenSymbol] ??=
	randomUUID());

export const jobIdSchema = Type.String({
	description: "Tracked job ID returned by start_tmux_job.",
	pattern: JOB_ID_PATTERN.source,
});

export const conditionSchema = Type.Object({
	type: Type.Enum(["shell_idle", "output_matches", "pane_dead"], {
		type: "string",
	}),
	generation: Type.Optional(
		Type.Integer({
			description:
				"Command generation. Required for shell_idle; optionally scopes an output match.",
			minimum: 1,
		}),
	),
	pattern: Type.Optional(
		Type.String({
			description:
				"Exact literal or regular expression to match in new output.",
			minLength: 1,
		}),
	),
	mode: Type.Optional(Type.Enum(["literal", "regex"], { type: "string" })),
	historical: Type.Optional(
		Type.Boolean({
			description:
				"Allow output_matches to inspect retained output from before registration.",
		}),
	),
});

export const startSchema = Type.Object({
	command: Type.String({
		description: "Shell command to run in the tracked tmux pane.",
		minLength: 1,
	}),
	name: Type.Optional(
		Type.String({
			description:
				"Short descriptive name used in the job ID and tmux session name.",
			minLength: 1,
			maxLength: 48,
		}),
	),
	cwd: Type.Optional(
		Type.String({
			description:
				"Working directory. Defaults to the current project directory.",
		}),
	),
});

export const waitFields = {
	job_id: jobIdSchema,
	until: Type.Optional(
		Type.Array(conditionSchema, {
			description:
				"Exact events to wait for. Conditions are ORed. Defaults to the latest command returning to the shell prompt.",
			minItems: 1,
		}),
	),
	timeout_seconds: Type.Optional(
		Type.Integer({
			description:
				"Maximum time to block. Defaults to one hour; maximum is seven days.",
			minimum: 1,
			maximum: MAX_WAIT_SECONDS,
		}),
	),
	output_lines: Type.Optional(
		Type.Integer({
			description:
				"Number of recent output lines to return when waiting ends.",
			minimum: 1,
			maximum: MAX_OUTPUT_LINES,
		}),
	),
};

export const waitSchema = Type.Object(waitFields);
export const watchSchema = Type.Object({
	job_id: jobIdSchema,
	until: waitFields.until,
});
export const jobSchema = Type.Object({ job_id: jobIdSchema });
export const outputSchema = Type.Object({
	job_id: jobIdSchema,
	lines: Type.Optional(
		Type.Integer({ minimum: 1, maximum: MAX_OUTPUT_LINES }),
	),
});
export const cancelSchema = Type.Object({
	job_id: jobIdSchema,
	force: Type.Optional(
		Type.Boolean({
			description:
				"Kill the tmux session if the command does not stop after Ctrl-C.",
		}),
	),
});
export const inputSchema = Type.Object({
	job_id: jobIdSchema,
	input: Type.String({
		description: "Literal text to send to the tracked tmux pane.",
	}),
	enter: Type.Optional(
		Type.Boolean({ description: "Press Enter after sending the text." }),
	),
});
export const followupSchema = Type.Object({
	job_id: jobIdSchema,
	command: Type.String({
		description: "Shell command to submit to the persistent tmux shell.",
		minLength: 1,
	}),
});

export type TmuxWaitCondition = Static<typeof conditionSchema>;
export type StartParams = Static<typeof startSchema>;
export type WaitParams = Static<typeof waitSchema>;
export type WatchParams = Static<typeof watchSchema>;
export type JobParams = Static<typeof jobSchema>;
export type OutputParams = Static<typeof outputSchema>;
export type CancelParams = Static<typeof cancelSchema>;
export type InputParams = Static<typeof inputSchema>;
export type FollowupParams = Static<typeof followupSchema>;

export type SessionStateName =
	"starting" | "idle" | "active" | "dead" | "removed";
export type WaitReason =
	"shell_idle" | "output_match" | "pane_dead" | "timeout" | "cancelled";

export type JobOwner = {
	sessionId: string;
	sessionFile: string;
	pid: number;
	processStartedAt?: number;
	runtimeToken: string;
};

export type JobMetadata = {
	version: number;
	id: string;
	name: string;
	session: string;
	target: string;
	cwd: string;
	createdAt: number;
	owner: JobOwner;
};

export type CommandState = {
	generation: number;
	startedAt: number;
	finishedAt?: number;
	exitCode?: number;
	command?: string;
};

export type SessionState = {
	version: number;
	state: SessionStateName;
	generation: number;
	eventOffset: number;
	updatedAt: number;
	activeGeneration?: number;
	pendingCommand?: { generation: number; command: string };
	error?: string;
};

export type Job = {
	metadata: JobMetadata;
	session: SessionState;
	latestCommand?: CommandState;
};

export type ShellEvent =
	| { type: "shell_ready" }
	| { type: "command_started"; generation: number }
	| { type: "command_finished"; generation: number; exitCode: number }
	| { type: "shell_exit"; generation: number; exitCode: number };

export type MaterializedCondition = TmuxWaitCondition & {
	outputOffset?: number;
};

export type WatchRegistration = {
	version: number;
	id: string;
	jobId: string;
	sessionFile: string;
	createdAt: number;
	conditions: MaterializedCondition[];
};

export type WatchRuntime = {
	context?: ExtensionContext;
	sessionFile?: string;
	registrations: Map<string, WatchRegistration>;
	controller?: AbortController;
	timer?: ReturnType<typeof setInterval>;
	checking: boolean;
	outputs: Map<string, string>;
};

export type OutputState = {
	version: number;
	totalBytes: number;
	retainedBytes: number;
	updatedAt: number;
	finishedOffsets?: Array<[generation: number, offset: number]>;
};

export type ConditionMatch = {
	reason: Exclude<WaitReason, "timeout" | "cancelled">;
	condition: MaterializedCondition;
};
