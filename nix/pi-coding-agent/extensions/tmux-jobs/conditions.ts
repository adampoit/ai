import type {
	AgentToolUpdateCallback,
	ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { formatDuration } from "./format.ts";
import { abortableDelay, pollMilliseconds } from "./shell.ts";
import {
	captureOutput,
	loadJob,
	readCommandHistory,
	readOutputSince,
	readOutputState,
	synchronizeJob,
} from "./state.ts";
import {
	DEFAULT_OUTPUT_LINES,
	DEFAULT_WAIT_SECONDS,
	OUTPUT_MARKER_TIMEOUT_MS,
	type CommandState,
	type ConditionMatch,
	type Job,
	type MaterializedCondition,
	type TmuxWaitCondition,
	type WaitParams,
	type WaitReason,
} from "./types.ts";

export async function materializeConditions(
	job: Job,
	conditions: TmuxWaitCondition[] | undefined,
): Promise<MaterializedCondition[]> {
	const requested: TmuxWaitCondition[] = conditions?.length
		? [...conditions]
		: job.latestCommand
			? [
					{
						type: "shell_idle" as const,
						generation: job.latestCommand.generation,
					},
				]
			: [{ type: "pane_dead" as const }];
	if (!requested.some((condition) => condition.type === "pane_dead")) {
		requested.push({ type: "pane_dead" });
	}
	const currentOffset = requested.some(
		(condition) =>
			condition.type === "output_matches" && !condition.historical,
	)
		? await registrationOffset(job)
		: 0;
	return requested.map((condition) => {
		if (
			condition.type === "shell_idle" &&
			condition.generation === undefined
		) {
			throw new Error("shell_idle requires a command generation");
		}
		if (condition.type === "output_matches") {
			if (!condition.pattern) {
				throw new Error("output_matches requires a pattern");
			}
			if (condition.mode === "regex") new RegExp(condition.pattern);
			return {
				...condition,
				outputOffset: condition.historical ? 0 : currentOffset,
			};
		}
		return { ...condition };
	});
}

// Shell events and pane output travel separate pipes, so the finished
// command's output may still be in flight when an idle shell is observed.
async function registrationOffset(job: Job): Promise<number> {
	const finished =
		job.session.state === "idle" ? job.session.generation : undefined;
	const deadline = Date.now() + OUTPUT_MARKER_TIMEOUT_MS;
	for (;;) {
		const state = await readOutputState(job.metadata.id);
		const marker = state.finishedOffsets?.find(
			([generation]) => generation === finished,
		);
		if (marker) return marker[1];
		if (!finished || Date.now() >= deadline) return state.totalBytes;
		await abortableDelay(pollMilliseconds());
	}
}

export async function matchConditions(
	job: Job,
	conditions: MaterializedCondition[],
): Promise<ConditionMatch | undefined> {
	let history: Map<number, CommandState> | undefined;
	for (const condition of conditions) {
		switch (condition.type) {
			case "shell_idle": {
				history ??= await readCommandHistory(job.metadata.id);
				const command = history.get(condition.generation!);
				if (command?.finishedAt !== undefined) {
					return { reason: "shell_idle", condition };
				}
				break;
			}
			case "pane_dead":
				if (
					job.session.state === "dead" ||
					job.session.state === "removed"
				) {
					return { reason: "pane_dead", condition };
				}
				break;
			case "output_matches": {
				if (
					condition.generation !== undefined &&
					job.session.generation !== condition.generation
				) {
					break;
				}
				const { output } = await readOutputSince(
					job.metadata.id,
					condition.outputOffset ?? 0,
				);
				const matched =
					condition.mode === "regex"
						? new RegExp(condition.pattern!).test(output)
						: output.includes(condition.pattern!);
				if (matched) return { reason: "output_match", condition };
				break;
			}
		}
	}
	return undefined;
}

const activeWaits = new Map<string, Set<AbortController>>();

function addActiveWait(jobId: string, controller: AbortController): void {
	const waits = activeWaits.get(jobId) ?? new Set();
	waits.add(controller);
	activeWaits.set(jobId, waits);
}

function removeActiveWait(jobId: string, controller: AbortController): void {
	const waits = activeWaits.get(jobId);
	waits?.delete(controller);
	if (waits?.size === 0) activeWaits.delete(jobId);
}

export function cancelActiveWaits(jobId?: string): void {
	const entries = jobId
		? ([[jobId, activeWaits.get(jobId) ?? new Set()]] as const)
		: [...activeWaits.entries()];
	for (const [, waits] of entries) {
		for (const controller of waits)
			controller.abort(new Error("Cancelled"));
	}
}

export async function waitForConditions(
	pi: ExtensionAPI,
	params: WaitParams,
	signal: AbortSignal | undefined,
	onUpdate?: AgentToolUpdateCallback<unknown>,
): Promise<{
	job: Job;
	output: string;
	reason: WaitReason;
	condition?: MaterializedCondition;
}> {
	const controller = new AbortController();
	const combinedSignal = signal
		? AbortSignal.any([signal, controller.signal])
		: controller.signal;
	const timeout = (params.timeout_seconds ?? DEFAULT_WAIT_SECONDS) * 1000;
	const outputLines = params.output_lines ?? DEFAULT_OUTPUT_LINES;
	const deadline = Date.now() + timeout;
	let lastOutput = "";
	let lastUpdate = 0;
	let job = await loadJob(params.job_id);
	addActiveWait(params.job_id, controller);
	try {
		job = await synchronizeJob(pi, params.job_id, combinedSignal);
		const conditions = await materializeConditions(job, params.until);
		onUpdate?.({ content: [], details: { jobId: params.job_id } });
		while (true) {
			const match = await matchConditions(job, conditions);
			const now = Date.now();
			const output = await captureOutput(
				pi,
				job,
				outputLines,
				combinedSignal,
			);
			if (output !== lastOutput || now - lastUpdate >= 10_000) {
				onUpdate?.({
					content: [
						{
							type: "text",
							text:
								output ||
								`Waiting for ${params.job_id} (${formatDuration(now - job.metadata.createdAt)} elapsed)…`,
						},
					],
					details: {
						jobId: params.job_id,
						state: job.session.state,
						generation: job.session.generation,
					},
				});
				lastOutput = output;
				lastUpdate = now;
			}
			if (match) {
				return {
					job,
					output,
					reason: match.reason,
					condition: match.condition,
				};
			}
			if (Date.now() >= deadline) {
				return { job, output, reason: "timeout" };
			}
			await abortableDelay(
				Math.min(
					pollMilliseconds(),
					Math.max(1, deadline - Date.now()),
				),
				combinedSignal,
			);
			job = await synchronizeJob(pi, params.job_id, combinedSignal);
		}
	} catch (error) {
		if (!combinedSignal.aborted) throw error;
		const finalJob = await synchronizeJob(
			pi,
			params.job_id,
			undefined,
		).catch(() => job);
		return {
			job: finalJob,
			output: await captureOutput(pi, finalJob, outputLines).catch(
				() => "",
			),
			reason: "cancelled",
		};
	} finally {
		removeActiveWait(params.job_id, controller);
	}
}
