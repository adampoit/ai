import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	cancelSchema,
	DEFAULT_OUTPUT_LINES,
	followupSchema,
	inputSchema,
	jobSchema,
	outputSchema,
	startSchema,
	TMUX_JOB_WATCH_STATE_EVENT,
	waitSchema,
	WATCH_STATUS_KEY,
	WATCH_WIDGET_KEY,
	watchSchema,
	STATE_VERSION,
	type CancelParams,
	type ConditionMatch,
	type FollowupParams,
	type InputParams,
	type Job,
	type JobParams,
	type OutputParams,
	type StartParams,
	type WatchParams,
	type WatchRegistration,
	type WatchRuntime,
	type WaitParams,
} from "./types.ts";
import { jobDirectory } from "./paths.ts";
import { captureOutput, runTmux, synchronizeJob } from "./state.ts";
import { formatJob } from "./format.ts";
import {
	abortableDelay,
	activeSubmissions,
	createJob,
	pollMilliseconds,
	sessionFile,
	submitCommand,
	waitForState,
} from "./shell.ts";
import {
	cancelActiveWaits,
	materializeConditions,
	matchConditions,
	waitForConditions,
} from "./conditions.ts";
import {
	cleanupJobSession,
	cleanupOrphanSessions,
	cleanupOwnedSessions,
	migrateLegacyJobs,
} from "./cleanup.ts";
import {
	registerWatch,
	removeWatch,
	restoreWatches,
	updateWatchUi,
} from "./watches.ts";

export { jobDirectory, TMUX_JOB_WATCH_STATE_EVENT };
export type { TmuxWaitCondition } from "./types.ts";

export default function tmuxJobsExtension(pi: ExtensionAPI): void {
	const runtime: WatchRuntime = {
		registrations: new Map(),
		checking: false,
		outputs: new Map(),
	};

	function publishWatchState(): void {
		if (!runtime.sessionFile) return;
		pi.events.emit(TMUX_JOB_WATCH_STATE_EVENT, {
			sessionFile: runtime.sessionFile,
			jobIds: [...runtime.registrations.keys()],
		});
	}

	async function finishWatch(
		registration: WatchRegistration,
		job: Job,
		match: ConditionMatch,
		output: string,
	): Promise<void> {
		if (
			!runtime.sessionFile ||
			runtime.registrations.get(registration.jobId)?.id !==
				registration.id
		) {
			return;
		}
		await removeWatch(registration.jobId, runtime.sessionFile);
		runtime.registrations.delete(registration.jobId);
		runtime.outputs.delete(registration.jobId);
		updateWatchUi(runtime);
		publishWatchState();
		pi.sendMessage(
			{
				customType: "tmux-job-event",
				content: `${formatJob(job, output, match.reason)}\n\nThe watched exact condition occurred. Inspect the result and continue the original task; do not merely acknowledge this notification.`,
				display: true,
				details: {
					jobId: registration.jobId,
					reason: match.reason,
					condition: match.condition,
				},
			},
			{ deliverAs: "followUp", triggerTurn: true },
		);
	}

	async function checkWatches(): Promise<void> {
		const context = runtime.context;
		const currentSessionFile = runtime.sessionFile;
		const controller = runtime.controller;
		if (
			runtime.checking ||
			!context ||
			!currentSessionFile ||
			!controller ||
			controller.signal.aborted
		) {
			return;
		}
		runtime.checking = true;
		try {
			for (const registration of [...runtime.registrations.values()]) {
				let job: Job;
				try {
					job = await synchronizeJob(
						pi,
						registration.jobId,
						controller.signal,
					);
					const output = await captureOutput(
						pi,
						job,
						DEFAULT_OUTPUT_LINES,
						controller.signal,
					);
					runtime.outputs.set(registration.jobId, output);
					const match = await matchConditions(
						job,
						registration.conditions,
					);
					if (match) {
						if (
							controller.signal.aborted ||
							runtime.controller !== controller ||
							runtime.sessionFile !== currentSessionFile
						) {
							return;
						}
						await finishWatch(registration, job, match, output);
					}
				} catch (error) {
					if (!controller.signal.aborted) {
						context.ui.notify(
							`Unable to monitor tmux job ${registration.jobId}: ${error instanceof Error ? error.message : String(error)}`,
							"error",
						);
					}
				}
			}
		} finally {
			runtime.checking = false;
			updateWatchUi(runtime);
		}
	}

	function startMonitor(): void {
		if (runtime.timer || runtime.registrations.size === 0) return;
		runtime.timer = setInterval(() => {
			void checkWatches().catch((error) => {
				runtime.context?.ui.notify(
					`Tmux job monitor failed: ${error instanceof Error ? error.message : String(error)}`,
					"error",
				);
			});
		}, pollMilliseconds());
		runtime.timer.unref?.();
		void checkWatches();
	}

	async function forgetRuntimeWatch(jobId: string): Promise<void> {
		if (runtime.sessionFile) await removeWatch(jobId, runtime.sessionFile);
		runtime.registrations.delete(jobId);
		runtime.outputs.delete(jobId);
		updateWatchUi(runtime);
		publishWatchState();
	}

	pi.registerTool({
		name: "start_tmux_job",
		label: "Start Tmux Job",
		description:
			"Create a persistent controlled shell in tmux, submit one command, and return after the shell acknowledges its command generation. The command continues asynchronously.",
		promptSnippet:
			"Start finite long-running work in a tracked, attachable tmux shell",
		promptGuidelines: [
			"Use start_tmux_job for finite long-running work that should remain inspectable in tmux. Then use one wait_for_tmux_job or watch_tmux_job call instead of repeated sleep or status calls.",
		],
		parameters: startSchema,
		async execute(
			_toolCallId,
			params: StartParams,
			signal,
			_onUpdate,
			ctx,
		) {
			const cwd = resolve(ctx.cwd, params.cwd ?? ".");
			const cwdStat = await stat(cwd).catch(() => undefined);
			if (!cwdStat?.isDirectory())
				throw new Error(`Not a directory: ${cwd}`);
			const { job, generation } = await createJob(
				pi,
				params,
				signal,
				cwd,
				ctx,
			);
			return {
				content: [
					{
						type: "text",
						text: `${formatJob(job)}\nCommand generation: ${generation}. Use wait_for_tmux_job for a blocking exact wait or watch_tmux_job to resume automatically.`,
					},
				],
				details: { jobId: job.metadata.id, generation, ...job },
			};
		},
	});

	pi.registerTool({
		name: "run_tmux_job_command",
		label: "Run Tmux Job Command",
		description:
			"Submit one follow-up command to an idle tracked shell and return as soon as the shell acknowledges the new generation. Rejects commands while the shell is active.",
		promptSnippet:
			"Submit a non-blocking command to an idle tracked tmux shell",
		parameters: followupSchema,
		async execute(_toolCallId, params: FollowupParams, signal) {
			const generation = await submitCommand(
				pi,
				params.job_id,
				params.command,
				signal,
			);
			const job = await synchronizeJob(pi, params.job_id, signal);
			return {
				content: [
					{
						type: "text",
						text: `Submitted command generation ${generation} to tmux job ${params.job_id}. It continues asynchronously.`,
					},
				],
				details: { jobId: params.job_id, generation, ...job },
			};
		},
	});

	pi.registerTool({
		name: "send_tmux_job_input",
		label: "Send Tmux Job Input",
		description:
			"Send literal terminal input, optionally followed by Enter. Input to an active foreground program does not create a command generation; a command entered at an idle shell does.",
		parameters: inputSchema,
		async execute(_toolCallId, params: InputParams, signal) {
			if (!params.input && !params.enter) {
				throw new Error(
					"send_tmux_job_input requires input or enter=true",
				);
			}
			const serializesSubmission = params.enter === true;
			if (serializesSubmission && activeSubmissions.has(params.job_id)) {
				throw new Error(
					`A command or input submission is already in progress for '${params.job_id}'`,
				);
			}
			if (serializesSubmission) activeSubmissions.add(params.job_id);
			try {
				const before = await synchronizeJob(pi, params.job_id, signal);
				if (
					before.session.state === "dead" ||
					before.session.state === "removed"
				) {
					throw new Error(
						`Tmux job '${params.job_id}' has no live pane`,
					);
				}
				await runTmux(
					pi,
					[
						"send-keys",
						"-l",
						"-t",
						before.metadata.target,
						params.input,
					],
					signal,
				);
				if (params.enter) {
					await runTmux(
						pi,
						["send-keys", "-t", before.metadata.target, "Enter"],
						signal,
					);
				}
				let generation: number | undefined;
				if (before.session.state === "idle" && params.enter) {
					const expected = before.session.generation + 1;
					try {
						const after = await waitForState(
							pi,
							params.job_id,
							(job) => job.session.generation >= expected,
							1_000,
							signal,
						);
						if (after.session.generation >= expected) {
							generation = expected;
						}
					} catch (error) {
						if (signal?.aborted) throw error;
					}
				}
				return {
					content: [
						{
							type: "text",
							text: `Sent input to tmux job ${params.job_id}${params.enter ? " and pressed Enter" : ""}.${generation ? ` Shell accepted generation ${generation}.` : ""}`,
						},
					],
					details: { jobId: params.job_id, generation },
				};
			} finally {
				if (serializesSubmission)
					activeSubmissions.delete(params.job_id);
			}
		},
	});

	pi.registerTool({
		name: "wait_for_tmux_job",
		label: "Wait for Tmux Job",
		description:
			"Remain in one tool call and stream pane output until an exact shell-idle generation, new output pattern, pane death, cancellation, or safety timeout occurs.",
		promptSnippet:
			"Wait for an exact tracked tmux event without repeated polling turns",
		promptGuidelines: [
			"Use wait_for_tmux_job, not bash sleep or repeated status calls, when waiting for a tracked tmux event. Timeout never proves completion, idleness, or an input prompt.",
		],
		parameters: waitSchema,
		async execute(_toolCallId, params: WaitParams, signal, onUpdate) {
			const result = await waitForConditions(
				pi,
				params,
				signal,
				onUpdate,
			);
			const suffix =
				result.reason === "timeout"
					? "\n\nThe safety timeout expired. This does not mean the command completed or needs input; register another deliberate wait/watch if appropriate."
					: result.reason === "cancelled"
						? "\n\nThe wait was cancelled without cancelling the tmux command."
						: "";
			return {
				content: [
					{
						type: "text",
						text: `${formatJob(result.job, result.output, result.reason)}${suffix}`,
					},
				],
				details: {
					jobId: params.job_id,
					reason: result.reason,
					condition: result.condition,
					...result.job,
				},
			};
		},
	});

	pi.registerTool({
		name: "watch_tmux_job",
		label: "Watch Tmux Job",
		description:
			"Durably register exact shell-idle, new-output, or pane-death conditions and return immediately. Pi updates a TUI widget and triggers exactly one follow-up turn when a condition occurs.",
		promptSnippet:
			"Resume automatically when an exact tracked tmux event occurs",
		promptGuidelines: [
			"After watch_tmux_job registers a watch, stop polling and end the current response. Pi resumes the agent only when the registered exact condition occurs.",
		],
		parameters: watchSchema,
		async execute(
			_toolCallId,
			params: WatchParams,
			signal,
			_onUpdate,
			ctx,
		) {
			const job = await synchronizeJob(pi, params.job_id, signal);
			const conditions = await materializeConditions(job, params.until);
			const alreadyMatched = await matchConditions(job, conditions);
			if (alreadyMatched) {
				const output = await captureOutput(
					pi,
					job,
					DEFAULT_OUTPUT_LINES,
					signal,
				);
				return {
					content: [
						{
							type: "text",
							text: formatJob(job, output, alreadyMatched.reason),
						},
					],
					details: {
						registered: false,
						match: alreadyMatched,
						...job,
					},
				};
			}
			runtime.context = ctx;
			runtime.sessionFile = sessionFile(ctx);
			if (!runtime.controller || runtime.controller.signal.aborted) {
				runtime.controller = new AbortController();
			}
			const registration: WatchRegistration = {
				version: STATE_VERSION,
				id: randomUUID(),
				jobId: params.job_id,
				sessionFile: runtime.sessionFile,
				createdAt: Date.now(),
				conditions,
			};
			await registerWatch(registration);
			runtime.registrations.set(params.job_id, registration);
			updateWatchUi(runtime);
			publishWatchState();
			startMonitor();
			return {
				content: [
					{
						type: "text",
						text: `Watching tmux job ${params.job_id}. Stop polling and end this response; Pi will resume you once when an exact condition occurs.`,
					},
				],
				details: { registered: true, jobId: params.job_id, conditions },
			};
		},
	});

	pi.registerTool({
		name: "get_tmux_job_status",
		label: "Tmux Job Status",
		description:
			"Report authoritative shell session state, active generation, and latest command result without waiting.",
		parameters: jobSchema,
		async execute(_toolCallId, params: JobParams, signal) {
			const job = await synchronizeJob(pi, params.job_id, signal);
			const output = await captureOutput(
				pi,
				job,
				DEFAULT_OUTPUT_LINES,
				signal,
			);
			return {
				content: [{ type: "text", text: formatJob(job, output) }],
				details: job,
			};
		},
	});

	pi.registerTool({
		name: "get_tmux_job_output",
		label: "Tmux Job Output",
		description:
			"Return a bounded tail of rendered or durable tmux output.",
		parameters: outputSchema,
		async execute(_toolCallId, params: OutputParams, signal) {
			const job = await synchronizeJob(pi, params.job_id, signal);
			const output = await captureOutput(
				pi,
				job,
				params.lines ?? DEFAULT_OUTPUT_LINES,
				signal,
			);
			return {
				content: [
					{
						type: "text",
						text:
							output ||
							`(No output captured for ${params.job_id}.)`,
					},
				],
				details: {
					jobId: params.job_id,
					state: job.session.state,
					generation: job.session.generation,
				},
			};
		},
	});

	pi.registerTool({
		name: "cleanup_tmux_job",
		label: "Clean Up Tmux Job",
		description:
			"Idempotently remove a tracked tmux session while retaining metadata, command history, and bounded durable output.",
		parameters: jobSchema,
		async execute(_toolCallId, params: JobParams, signal) {
			let job = await synchronizeJob(pi, params.job_id, signal);
			const output = await captureOutput(
				pi,
				job,
				DEFAULT_OUTPUT_LINES,
				signal,
			);
			await forgetRuntimeWatch(params.job_id);
			job = await cleanupJobSession(
				pi,
				job,
				"The tmux session was explicitly cleaned up.",
			);
			return {
				content: [{ type: "text", text: formatJob(job, output) }],
				details: job,
			};
		},
	});

	pi.registerTool({
		name: "cancel_tmux_job",
		label: "Cancel Tmux Job",
		description:
			"Send Ctrl-C to the active foreground command. With force=true, remove the tmux session if the shell does not become idle after a short grace period.",
		parameters: cancelSchema,
		async execute(_toolCallId, params: CancelParams, signal) {
			let job = await synchronizeJob(pi, params.job_id, signal);
			if (job.session.state === "active") {
				const generation = job.session.activeGeneration!;
				await runTmux(
					pi,
					["send-keys", "-t", job.metadata.target, "C-c"],
					signal,
				);
				const deadline = Date.now() + 1_000;
				while (
					job.session.state === "active" &&
					Date.now() < deadline
				) {
					await abortableDelay(pollMilliseconds(), signal);
					job = await synchronizeJob(pi, params.job_id, signal);
				}
				if (
					job.session.state === "active" &&
					job.session.activeGeneration === generation &&
					params.force
				) {
					await forgetRuntimeWatch(params.job_id);
					job = await cleanupJobSession(
						pi,
						job,
						"The tmux session was forcefully terminated.",
					);
				}
			}
			const output = await captureOutput(
				pi,
				job,
				DEFAULT_OUTPUT_LINES,
				signal,
			);
			return {
				content: [{ type: "text", text: formatJob(job, output) }],
				details: job,
			};
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		if (runtime.timer) clearInterval(runtime.timer);
		runtime.timer = undefined;
		runtime.controller?.abort();
		await migrateLegacyJobs(pi, ctx);
		await cleanupOrphanSessions(pi, ctx);
		runtime.context = ctx;
		runtime.sessionFile = sessionFile(ctx);
		runtime.controller = new AbortController();
		runtime.registrations = await restoreWatches(runtime.sessionFile);
		runtime.outputs.clear();
		updateWatchUi(runtime);
		publishWatchState();
		startMonitor();
	});

	pi.on("session_shutdown", async (event, ctx) => {
		if (runtime.timer) clearInterval(runtime.timer);
		runtime.timer = undefined;
		runtime.controller?.abort();
		runtime.controller = undefined;
		cancelActiveWaits();
		if (event.reason !== "reload") {
			await cleanupOwnedSessions(pi, ctx);
		}
		runtime.registrations.clear();
		runtime.outputs.clear();
		activeSubmissions.clear();
		runtime.checking = false;
		if (ctx.hasUI) {
			ctx.ui.setStatus(WATCH_STATUS_KEY, undefined);
			ctx.ui.setWidget(WATCH_WIDGET_KEY, undefined);
		}
		runtime.context = undefined;
		runtime.sessionFile = undefined;
	});
}
