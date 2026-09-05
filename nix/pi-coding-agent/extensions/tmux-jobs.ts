import { randomUUID, createHash } from "node:crypto";
import {
	chmod,
	mkdir,
	open,
	readdir,
	readFile,
	rename,
	stat,
	unlink,
	writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";

const STATE_VERSION = 1;
const DEFAULT_WAIT_SECONDS = 60 * 60;
const MAX_WAIT_SECONDS = 7 * 24 * 60 * 60;
const DEFAULT_OUTPUT_LINES = 200;
const MAX_OUTPUT_LINES = 500;
const OUTPUT_READ_BYTES = 48 * 1024;
const WATCH_STATUS_KEY = "tmux-jobs";
export const TMUX_JOB_WATCH_STATE_EVENT = "tmux-jobs:watch-state";
const JOB_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

const jobIdSchema = Type.String({
	description: "Tracked job ID returned by start_tmux_job.",
	pattern: JOB_ID_PATTERN.source,
});

const startSchema = Type.Object({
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

const waitSchema = Type.Object({
	job_id: jobIdSchema,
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
});

const jobSchema = Type.Object({ job_id: jobIdSchema });
const outputSchema = Type.Object({
	job_id: jobIdSchema,
	lines: Type.Optional(
		Type.Integer({ minimum: 1, maximum: MAX_OUTPUT_LINES }),
	),
});
const cancelSchema = Type.Object({
	job_id: jobIdSchema,
	force: Type.Optional(
		Type.Boolean({
			description:
				"Kill the tmux session if the command does not stop after Ctrl-C.",
		}),
	),
});

type StartParams = Static<typeof startSchema>;
type WaitParams = Static<typeof waitSchema>;
type JobParams = Static<typeof jobSchema>;
type OutputParams = Static<typeof outputSchema>;
type CancelParams = Static<typeof cancelSchema>;

type JobState = "running" | "succeeded" | "failed" | "cancelled" | "lost";

type JobMetadata = {
	version: number;
	id: string;
	name: string;
	session: string;
	target: string;
	cwd: string;
	createdAt: number;
};

type JobStatus = {
	state: JobState;
	startedAt: number;
	finishedAt?: number;
	exitCode?: number;
	error?: string;
};

type Job = {
	metadata: JobMetadata;
	status: JobStatus;
};

type WatchRegistration = {
	version: number;
	jobId: string;
	sessionFile: string;
	createdAt: number;
};

type WatchRuntime = {
	context?: ExtensionContext;
	sessionFile?: string;
	jobIds: Set<string>;
	controller?: AbortController;
	timer?: ReturnType<typeof setInterval>;
	checking: boolean;
};

function stateRoot(): string {
	if (process.env.PI_TMUX_JOB_STATE_DIR) {
		return resolve(process.env.PI_TMUX_JOB_STATE_DIR);
	}
	const stateHome = process.env.XDG_STATE_HOME
		? resolve(process.env.XDG_STATE_HOME)
		: join(homedir(), ".local", "state");
	return join(stateHome, "pi", "tmux-jobs");
}

export function jobDirectory(jobId: string): string {
	validateJobId(jobId);
	return join(stateRoot(), jobId);
}

function metadataPath(jobId: string): string {
	return join(jobDirectory(jobId), "metadata.json");
}

function statusPath(jobId: string): string {
	return join(jobDirectory(jobId), "status.json");
}

function outputPath(jobId: string): string {
	return join(jobDirectory(jobId), "output.log");
}

function watchesDirectory(jobId: string): string {
	return join(jobDirectory(jobId), "watches");
}

function watchPath(jobId: string, sessionFile: string): string {
	const key = createHash("sha256").update(sessionFile).digest("hex");
	return join(watchesDirectory(jobId), `${key}.json`);
}

function validateJobId(jobId: string): void {
	if (!JOB_ID_PATTERN.test(jobId))
		throw new Error(`Invalid job ID '${jobId}'`);
}

function slugify(value: string): string {
	const slug = value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 32)
		.replace(/-+$/g, "");
	return slug || "job";
}

function inferName(command: string): string {
	const firstWord = command.trim().split(/\s+/)[0] ?? "job";
	return slugify(firstWord.split("/").at(-1) ?? firstWord);
}

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'"'"'`)}'`;
}

async function writeJson(path: string, value: unknown): Promise<void> {
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
	await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, {
		mode: 0o600,
	});
	await rename(temporaryPath, path);
}

async function readJson<T>(path: string): Promise<T> {
	return JSON.parse(await readFile(path, "utf8")) as T;
}

async function loadJob(jobId: string): Promise<Job> {
	validateJobId(jobId);
	try {
		const [metadata, status] = await Promise.all([
			readJson<JobMetadata>(metadataPath(jobId)),
			readJson<JobStatus>(statusPath(jobId)),
		]);
		if (metadata.version !== STATE_VERSION || metadata.id !== jobId) {
			throw new Error("unsupported or inconsistent metadata");
		}
		return { metadata, status };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			throw new Error(`Unknown tmux job '${jobId}'`);
		}
		throw new Error(
			`Unable to load tmux job '${jobId}': ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

function terminal(state: JobState): boolean {
	return state !== "running";
}

function stateFromExitCode(exitCode: number): JobState {
	if (exitCode === 0) return "succeeded";
	if (exitCode === 130 || exitCode === 143) return "cancelled";
	return "failed";
}

async function runTmux(
	pi: ExtensionAPI,
	args: string[],
	signal?: AbortSignal,
): Promise<string> {
	const result = await pi.exec("tmux", args, { signal, timeout: 10_000 });
	if (result.code !== 0) {
		throw new Error(
			result.stderr.trim() ||
				result.stdout.trim() ||
				`tmux ${args[0] ?? "command"} exited with code ${result.code}`,
		);
	}
	return result.stdout;
}

async function refreshStatus(
	pi: ExtensionAPI,
	job: Job,
	signal?: AbortSignal,
): Promise<Job> {
	if (terminal(job.status.state)) return job;

	const result = await pi.exec(
		"tmux",
		[
			"display-message",
			"-p",
			"-t",
			job.metadata.target,
			"#{pane_dead}\t#{pane_dead_status}",
		],
		{ signal, timeout: 10_000 },
	);

	if (result.code !== 0) {
		const latest = await loadJob(job.metadata.id);
		if (terminal(latest.status.state)) return latest;
		const status: JobStatus = {
			...latest.status,
			state: "lost",
			finishedAt: Date.now(),
			error: "The tracked tmux pane no longer exists.",
		};
		await writeJson(statusPath(job.metadata.id), status);
		return { metadata: latest.metadata, status };
	}

	const [deadText, exitText] = result.stdout.trim().split("\t");
	if (deadText === "1") {
		const latest = await loadJob(job.metadata.id);
		if (terminal(latest.status.state)) return latest;
		const parsedExitCode = Number.parseInt(exitText ?? "", 10);
		const exitCode = Number.isFinite(parsedExitCode) ? parsedExitCode : 1;
		const status: JobStatus = {
			...latest.status,
			state: stateFromExitCode(exitCode),
			finishedAt: Date.now(),
			exitCode,
			error: "The pane exited before writing its completion status.",
		};
		await writeJson(statusPath(job.metadata.id), status);
		return { metadata: latest.metadata, status };
	}

	return job;
}

async function currentJob(
	pi: ExtensionAPI,
	jobId: string,
	signal?: AbortSignal,
): Promise<Job> {
	return refreshStatus(pi, await loadJob(jobId), signal);
}

function cleanOutput(output: string, lines: number): string {
	return stripVTControlCharacters(output)
		.replace(/\r/g, "")
		.split("\n")
		.filter((line) => !/^Pane is dead \(status .+\)$/.test(line))
		.join("\n")
		.trimEnd()
		.split("\n")
		.slice(-lines)
		.join("\n");
}

async function readOutputFile(jobId: string, lines: number): Promise<string> {
	let handle;
	try {
		handle = await open(outputPath(jobId), "r");
		const { size } = await handle.stat();
		const length = Math.min(size, OUTPUT_READ_BYTES);
		const buffer = Buffer.alloc(length);
		await handle.read(buffer, 0, length, size - length);
		let text = buffer.toString("utf8");
		if (size > length) text = text.replace(/^[^\n]*\n?/, "");
		return cleanOutput(text, lines);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
		throw error;
	} finally {
		await handle?.close();
	}
}

async function captureOutput(
	pi: ExtensionAPI,
	job: Job,
	lines: number,
	signal?: AbortSignal,
): Promise<string> {
	if (terminal(job.status.state)) {
		const durableOutput = await readOutputFile(job.metadata.id, lines);
		if (durableOutput) return durableOutput;
	}

	const result = await pi.exec(
		"tmux",
		[
			"capture-pane",
			"-p",
			"-J",
			"-t",
			job.metadata.target,
			"-S",
			`-${lines}`,
		],
		{ signal, timeout: 10_000 },
	);
	if (result.code === 0) return cleanOutput(result.stdout, lines);
	return readOutputFile(job.metadata.id, lines);
}

function formatDuration(milliseconds: number): string {
	const seconds = Math.max(0, Math.round(milliseconds / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
	const hours = Math.floor(minutes / 60);
	return `${hours}h ${minutes % 60}m`;
}

function formatJob(job: Job, output = ""): string {
	const elapsed =
		(job.status.finishedAt ?? Date.now()) - job.status.startedAt;
	const exit =
		job.status.exitCode === undefined
			? ""
			: `, exit ${job.status.exitCode}`;
	const error = job.status.error ? `\n${job.status.error}` : "";
	const recentOutput = output ? `\n\nRecent output:\n${output}` : "";
	return [
		`Tmux job ${job.metadata.id}: ${job.status.state}${exit} after ${formatDuration(elapsed)}.`,
		`Session: ${job.metadata.session}`,
		`Attach: tmux attach -t ${shellQuote(job.metadata.session)}`,
		`${error}${recentOutput}`,
	]
		.filter(Boolean)
		.join("\n");
}

function runnerScript(jobId: string): string {
	const statusFile = statusPath(jobId);
	const commandFile = join(jobDirectory(jobId), "command.sh");
	const gateFile = join(jobDirectory(jobId), "start");
	return `#!/usr/bin/env bash
set +e
umask 077
status_file=${shellQuote(statusFile)}
command_file=${shellQuote(commandFile)}
gate_file=${shellQuote(gateFile)}

write_status() {
  local exit_code="$1"
  local state="failed"
  if [[ "$exit_code" -eq 0 ]]; then
    state="succeeded"
  elif [[ "$exit_code" -eq 130 || "$exit_code" -eq 143 ]]; then
    state="cancelled"
  fi
  local temporary_file="${statusFile}.runner.$$.tmp"
  printf '{"state":"%s","startedAt":%s,"finishedAt":%s,"exitCode":%s}\n' \\
    "$state" "\${started_at}" "$(( $(date +%s) * 1000 ))" "$exit_code" > "$temporary_file"
  mv -f "$temporary_file" "$status_file"
}

finish() {
  local exit_code="$?"
  sleep 0.1
  write_status "$exit_code"
  rm -f "$command_file"
}

while [[ ! -e "$gate_file" ]]; do
  sleep 0.05
done
started_at=$(( $(date +%s) * 1000 ))
trap 'exit 130' INT
trap 'exit 143' TERM
trap finish EXIT
bash "$command_file"
exit $?
`;
}

function outputSinkScript(): string {
	return `const fs = require("node:fs");
const outputPath = process.argv[2];
const maximumBytes = 1024 * 1024;
let output = Buffer.alloc(0);
let dirty = false;
let flushTimer;

function flush() {
  if (!dirty) return;
  const temporaryPath = outputPath + ".sink." + process.pid + ".tmp";
  fs.writeFileSync(temporaryPath, output, { mode: 0o600 });
  fs.renameSync(temporaryPath, outputPath);
  dirty = false;
  flushTimer = undefined;
}

process.stdin.on("data", (chunk) => {
  output = Buffer.concat([output, chunk]);
  if (output.length > maximumBytes) output = output.subarray(output.length - maximumBytes);
  dirty = true;
  flushTimer ??= setTimeout(flush, 50);
});
process.stdin.on("end", () => {
  flush();
  process.exit(0);
});
process.stdin.on("error", () => process.exit(1));
setInterval(flush, 1000).unref();
`;
}

async function createJob(
	pi: ExtensionAPI,
	params: StartParams,
	signal: AbortSignal | undefined,
	cwd: string,
): Promise<Job> {
	const name = slugify(params.name ?? inferName(params.command));
	const id = `${name}-${randomUUID().slice(0, 8)}`;
	const session = `agent-${id}`;
	const target = `${session}:0.0`;
	const directory = jobDirectory(id);
	const createdAt = Date.now();
	const metadata: JobMetadata = {
		version: STATE_VERSION,
		id,
		name,
		session,
		target,
		cwd,
		createdAt,
	};
	const status: JobStatus = { state: "running", startedAt: createdAt };
	const commandFile = join(directory, "command.sh");
	const runnerFile = join(directory, "runner.sh");
	const outputSinkFile = join(directory, "output-sink.cjs");
	const gateFile = join(directory, "start");

	await mkdir(stateRoot(), { recursive: true, mode: 0o700 });
	await mkdir(directory, { recursive: false, mode: 0o700 });
	await Promise.all([
		writeJson(metadataPath(id), metadata),
		writeJson(statusPath(id), status),
		writeFile(commandFile, `#!/usr/bin/env bash\n${params.command}\n`, {
			mode: 0o700,
		}),
		writeFile(runnerFile, runnerScript(id), { mode: 0o700 }),
		writeFile(outputSinkFile, outputSinkScript(), { mode: 0o700 }),
		writeFile(outputPath(id), "", { mode: 0o600 }),
	]);
	await Promise.all([
		chmod(commandFile, 0o700),
		chmod(runnerFile, 0o700),
		chmod(outputSinkFile, 0o700),
	]);

	let sessionCreated = false;
	try {
		await runTmux(
			pi,
			["new-session", "-d", "-s", session, "-c", cwd],
			signal,
		);
		sessionCreated = true;
		await runTmux(
			pi,
			["set-option", "-w", "-t", session, "remain-on-exit", "on"],
			signal,
		);
		await runTmux(
			pi,
			[
				"respawn-pane",
				"-k",
				"-t",
				target,
				`bash ${shellQuote(runnerFile)}`,
			],
			signal,
		);
		await runTmux(
			pi,
			[
				"pipe-pane",
				"-o",
				"-t",
				target,
				`${shellQuote(process.execPath)} ${shellQuote(outputSinkFile)} ${shellQuote(outputPath(id))}`,
			],
			signal,
		);
		await writeFile(gateFile, "start\n", { mode: 0o600 });
		return { metadata, status };
	} catch (error) {
		if (sessionCreated) {
			await pi.exec("tmux", ["kill-session", "-t", session], {
				timeout: 10_000,
			});
		}
		await writeJson(statusPath(id), {
			...status,
			state: "failed",
			finishedAt: Date.now(),
			error: error instanceof Error ? error.message : String(error),
		} satisfies JobStatus);
		await unlink(commandFile).catch(() => undefined);
		throw error;
	}
}

function abortableDelay(
	milliseconds: number,
	signal?: AbortSignal,
): Promise<void> {
	return new Promise((resolveDelay, reject) => {
		if (signal?.aborted) {
			reject(signal.reason ?? new Error("Cancelled"));
			return;
		}
		const timer = setTimeout(done, milliseconds);
		function done() {
			signal?.removeEventListener("abort", aborted);
			resolveDelay();
		}
		function aborted() {
			clearTimeout(timer);
			reject(signal?.reason ?? new Error("Cancelled"));
		}
		signal?.addEventListener("abort", aborted, { once: true });
	});
}

function sessionFile(ctx: ExtensionContext): string {
	return ctx.sessionManager.getSessionFile() ?? `ephemeral:${process.pid}`;
}

async function registerWatch(
	jobId: string,
	currentSessionFile: string,
): Promise<void> {
	const registration: WatchRegistration = {
		version: STATE_VERSION,
		jobId,
		sessionFile: currentSessionFile,
		createdAt: Date.now(),
	};
	await writeJson(watchPath(jobId, currentSessionFile), registration);
}

async function removeWatch(
	jobId: string,
	currentSessionFile: string,
): Promise<void> {
	await unlink(watchPath(jobId, currentSessionFile)).catch((error) => {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	});
}

async function restoreWatches(
	currentSessionFile: string,
): Promise<Set<string>> {
	const restored = new Set<string>();
	let entries;
	try {
		entries = await readdir(stateRoot(), { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return restored;
		throw error;
	}
	for (const entry of entries) {
		if (!entry.isDirectory() || !JOB_ID_PATTERN.test(entry.name)) continue;
		try {
			const registration = await readJson<WatchRegistration>(
				watchPath(entry.name, currentSessionFile),
			);
			if (
				registration.version === STATE_VERSION &&
				registration.jobId === entry.name &&
				registration.sessionFile === currentSessionFile
			) {
				restored.add(entry.name);
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	return restored;
}

function updateWatchStatus(runtime: WatchRuntime): void {
	const count = runtime.jobIds.size;
	if (count === 0 && runtime.timer) {
		clearInterval(runtime.timer);
		runtime.timer = undefined;
	}
	if (!runtime.context?.hasUI) return;
	runtime.context.ui.setStatus(
		WATCH_STATUS_KEY,
		count === 0
			? undefined
			: `${count} tmux job${count === 1 ? "" : "s"} watched`,
	);
}

function watchPollMilliseconds(): number {
	const configured = Number.parseInt(
		process.env.PI_TMUX_JOB_POLL_MS ?? "",
		10,
	);
	return Number.isFinite(configured) && configured >= 10 ? configured : 2_000;
}

export default function tmuxJobsExtension(pi: ExtensionAPI): void {
	const runtime: WatchRuntime = { jobIds: new Set(), checking: false };

	function publishWatchState(): void {
		if (!runtime.sessionFile) return;
		pi.events.emit(TMUX_JOB_WATCH_STATE_EVENT, {
			sessionFile: runtime.sessionFile,
			jobIds: [...runtime.jobIds],
		});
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
		let watchStateChanged = false;
		try {
			for (const jobId of [...runtime.jobIds]) {
				let job: Job;
				try {
					job = await currentJob(pi, jobId, controller.signal);
				} catch (error) {
					if (!controller.signal.aborted) {
						context.ui.notify(
							`Unable to monitor tmux job ${jobId}: ${error instanceof Error ? error.message : String(error)}`,
							"error",
						);
					}
					continue;
				}
				if (!terminal(job.status.state)) continue;

				const output = await captureOutput(
					pi,
					job,
					DEFAULT_OUTPUT_LINES,
					controller.signal,
				);
				if (
					controller.signal.aborted ||
					runtime.controller !== controller ||
					runtime.sessionFile !== currentSessionFile
				) {
					return;
				}
				pi.sendMessage(
					{
						customType: "tmux-job-complete",
						content: `${formatJob(job, output)}\n\nThe watched job reached a terminal state. Inspect the result and continue the original task; do not merely acknowledge this notification.`,
						display: true,
						details: { jobId, status: job.status },
					},
					{ deliverAs: "followUp", triggerTurn: true },
				);
				await removeWatch(jobId, currentSessionFile);
				runtime.jobIds.delete(jobId);
				watchStateChanged = true;
			}
		} finally {
			runtime.checking = false;
			updateWatchStatus(runtime);
			if (watchStateChanged) publishWatchState();
		}
	}

	function startMonitor(): void {
		if (runtime.timer || runtime.jobIds.size === 0) return;
		runtime.timer = setInterval(() => {
			void checkWatches().catch((error) => {
				runtime.context?.ui.notify(
					`Tmux job monitor failed: ${error instanceof Error ? error.message : String(error)}`,
					"error",
				);
			});
		}, watchPollMilliseconds());
		runtime.timer.unref?.();
		void checkWatches();
	}

	pi.registerTool({
		name: "start_tmux_job",
		label: "Start Tmux Job",
		description:
			"Start a finite long-running shell command in a detached, attachable tmux session with durable status and output tracking. Returns a job ID for the other tmux job tools.",
		promptSnippet:
			"Start finite long-running work in a tracked, attachable tmux session",
		promptGuidelines: [
			"Use start_tmux_job for finite long-running background work that should remain inspectable in tmux. After starting it, use wait_for_tmux_job or watch_tmux_job instead of repeated sleep and status commands.",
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
			const job = await createJob(pi, params, signal, cwd);
			return {
				content: [
					{
						type: "text",
						text: `${formatJob(job)}\nUse wait_for_tmux_job for a blocking wait or watch_tmux_job to resume automatically when it finishes.`,
					},
				],
				details: { jobId: job.metadata.id, ...job },
			};
		},
	});

	pi.registerTool({
		name: "wait_for_tmux_job",
		label: "Wait for Tmux Job",
		description:
			"Block inside one tool call until a tracked tmux job completes, fails, is cancelled, is lost, or reaches the timeout. Progress updates do not return control to the model.",
		promptSnippet:
			"Wait for a tracked tmux job without repeated sleep or polling turns",
		promptGuidelines: [
			"Use wait_for_tmux_job, not bash sleep, when waiting for a tracked tmux job. A timeout means the job is still running and must not be reported as complete.",
		],
		parameters: waitSchema,
		async execute(_toolCallId, params: WaitParams, signal, onUpdate) {
			const timeout =
				(params.timeout_seconds ?? DEFAULT_WAIT_SECONDS) * 1000;
			const outputLines = params.output_lines ?? DEFAULT_OUTPUT_LINES;
			const deadline = Date.now() + timeout;
			let lastUpdate = 0;
			let job = await currentJob(pi, params.job_id, signal);
			while (!terminal(job.status.state) && Date.now() < deadline) {
				const now = Date.now();
				if (now - lastUpdate >= 10_000) {
					onUpdate?.({
						content: [
							{
								type: "text",
								text: `Waiting for ${params.job_id} (${formatDuration(now - job.status.startedAt)} elapsed)…`,
							},
						],
						details: {
							jobId: params.job_id,
							state: job.status.state,
						},
					});
					lastUpdate = now;
				}
				await abortableDelay(
					Math.min(
						watchPollMilliseconds(),
						Math.max(1, deadline - Date.now()),
					),
					signal,
				);
				job = await currentJob(pi, params.job_id, signal);
			}
			const output = await captureOutput(pi, job, outputLines, signal);
			const timedOut = !terminal(job.status.state);
			return {
				content: [
					{
						type: "text",
						text: timedOut
							? `${formatJob(job, output)}\n\nThe wait timed out, but the job is still running. Wait again or register watch_tmux_job; do not claim the job completed.`
							: formatJob(job, output),
					},
				],
				details: { jobId: params.job_id, timedOut, ...job },
			};
		},
	});

	pi.registerTool({
		name: "watch_tmux_job",
		label: "Watch Tmux Job",
		description:
			"Persistently watch a running tmux job. When it reaches a terminal state, Pi injects its result and automatically starts a turn so the agent can continue the original task.",
		promptSnippet: "Resume automatically when a tracked tmux job finishes",
		promptGuidelines: [
			"After watch_tmux_job registers a watch, stop polling and end the current response. Pi will automatically resume the agent when the job finishes.",
		],
		parameters: jobSchema,
		async execute(_toolCallId, params: JobParams, signal, _onUpdate, ctx) {
			const job = await currentJob(pi, params.job_id, signal);
			if (terminal(job.status.state)) {
				const output = await captureOutput(
					pi,
					job,
					DEFAULT_OUTPUT_LINES,
					signal,
				);
				return {
					content: [{ type: "text", text: formatJob(job, output) }],
					details: { registered: false, ...job },
				};
			}

			runtime.context = ctx;
			runtime.sessionFile = sessionFile(ctx);
			if (!runtime.controller || runtime.controller.signal.aborted) {
				runtime.controller = new AbortController();
			}
			await registerWatch(params.job_id, runtime.sessionFile);
			runtime.jobIds.add(params.job_id);
			updateWatchStatus(runtime);
			publishWatchState();
			startMonitor();
			return {
				content: [
					{
						type: "text",
						text: `Watching tmux job ${params.job_id}. Stop polling and end this response; Pi will automatically resume you with the final status and output.`,
					},
				],
				details: { registered: true, jobId: params.job_id },
			};
		},
	});

	pi.registerTool({
		name: "get_tmux_job_status",
		label: "Tmux Job Status",
		description:
			"Get the current state and recent output of a tracked tmux job without waiting.",
		parameters: jobSchema,
		async execute(_toolCallId, params: JobParams, signal) {
			const job = await currentJob(pi, params.job_id, signal);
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
		description: "Get a bounded tail of output from a tracked tmux job.",
		parameters: outputSchema,
		async execute(_toolCallId, params: OutputParams, signal) {
			const job = await currentJob(pi, params.job_id, signal);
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
				details: { jobId: params.job_id, state: job.status.state },
			};
		},
	});

	pi.registerTool({
		name: "cancel_tmux_job",
		label: "Cancel Tmux Job",
		description:
			"Send Ctrl-C to a running tracked tmux job. With force=true, kill the tmux session if it remains running after a short grace period.",
		parameters: cancelSchema,
		async execute(_toolCallId, params: CancelParams, signal) {
			let job = await currentJob(pi, params.job_id, signal);
			if (!terminal(job.status.state)) {
				await runTmux(
					pi,
					["send-keys", "-t", job.metadata.target, "C-c"],
					signal,
				);
				await abortableDelay(1_000, signal);
				job = await currentJob(pi, params.job_id, signal);
				if (!terminal(job.status.state) && params.force) {
					await runTmux(
						pi,
						["kill-session", "-t", job.metadata.session],
						signal,
					);
					const status: JobStatus = {
						...job.status,
						state: "cancelled",
						finishedAt: Date.now(),
						error: "The tmux session was forcefully terminated.",
					};
					await writeJson(statusPath(params.job_id), status);
					job = { metadata: job.metadata, status };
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
		runtime.context = ctx;
		runtime.sessionFile = sessionFile(ctx);
		runtime.controller = new AbortController();
		runtime.jobIds = await restoreWatches(runtime.sessionFile);
		updateWatchStatus(runtime);
		publishWatchState();
		startMonitor();
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		if (runtime.timer) clearInterval(runtime.timer);
		runtime.timer = undefined;
		runtime.controller?.abort();
		runtime.controller = undefined;
		runtime.context = undefined;
		runtime.sessionFile = undefined;
		runtime.jobIds.clear();
		runtime.checking = false;
		if (ctx.hasUI) ctx.ui.setStatus(WATCH_STATUS_KEY, undefined);
	});
}
