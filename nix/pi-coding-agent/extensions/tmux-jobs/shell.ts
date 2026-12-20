import { randomUUID } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { shellQuote } from "./format.ts";
import {
	commandHistoryPath,
	jobDirectory,
	metadataPath,
	outputPath,
	outputStatePath,
	readJson,
	sessionStatePath,
	shellEventsPath,
	stateRoot,
	writeJson,
} from "./paths.ts";
import {
	runTmux,
	synchronizeJob,
	synchronizeJobUnlocked,
	withSynchronizationLock,
	loadJob,
} from "./state.ts";
import {
	COMMAND_START_TIMEOUT_MS,
	MAX_DURABLE_OUTPUT_BYTES,
	OUTPUT_MARKER_OSC,
	OWNER_CHECK_INTERVAL_MS,
	RUNTIME_TOKEN,
	SHELL_START_TIMEOUT_MS,
	STATE_VERSION,
	type Job,
	type JobMetadata,
	type OutputState,
	type SessionState,
	type StartParams,
} from "./types.ts";

function controlledShellRc(jobId: string, markerToken: string): string {
	return `set +e
umask 077
__pi_events=${shellQuote(shellEventsPath(jobId))}
__pi_marker=${shellQuote(`\\033]${OUTPUT_MARKER_OSC};${markerToken}:`)}
__pi_generation=0
__pi_active=0
__pi_prompt_armed=0
__pi_ready=0

__pi_emit() {
  printf '%s\\n' "$1" >> "$__pi_events"
}

__pi_debug() {
  local command="$1"
  if [[ "$__pi_prompt_armed" -eq 1 && "$__pi_active" -eq 0 && "$command" != "__pi_precmd" ]]; then
    __pi_prompt_armed=0
    __pi_active=1
    __pi_generation=$((__pi_generation + 1))
    __pi_emit "{\\"type\\":\\"command_started\\",\\"generation\\":$__pi_generation}"
  fi
}

__pi_precmd() {
  local exit_code=$?
  if [[ "$__pi_active" -eq 1 ]]; then
    printf '%b%s\\a' "$__pi_marker" "$__pi_generation"
    __pi_emit "{\\"type\\":\\"command_finished\\",\\"generation\\":$__pi_generation,\\"exitCode\\":$exit_code}"
    __pi_active=0
  elif [[ "$__pi_ready" -eq 0 ]]; then
    __pi_ready=1
    __pi_emit '{"type":"shell_ready"}'
  fi
  __pi_prompt_armed=1
}

__pi_shell_exit() {
  local exit_code="$1"
  __pi_emit "{\\"type\\":\\"shell_exit\\",\\"generation\\":$__pi_generation,\\"exitCode\\":$exit_code}"
}

PS1='pi-job$ '
PS2='> '
PROMPT_COMMAND='__pi_precmd'
trap '__pi_debug "$BASH_COMMAND"' DEBUG
trap '__pi_shell_exit "$?"' EXIT
`;
}

function outputSinkScript(): string {
	return `const fs = require("node:fs");
const crypto = require("node:crypto");
const outputPath = process.argv[2];
const statePath = process.argv[3];
const marker = Buffer.from("\\x1b]${OUTPUT_MARKER_OSC};" + process.argv[4] + ":");
const ownerPid = Number(process.argv[5]);
const tmuxSocket = process.argv[6];
const sessionName = process.argv[7];
const maximumBytes = ${MAX_DURABLE_OUTPUT_BYTES};
const maximumMarkerBytes = marker.length + 20;
let output = Buffer.alloc(0);
let pending = Buffer.alloc(0);
let totalBytes = 0;
let finishedOffsets = [];
let dirty = false;

function atomicWrite(path, data) {
  const temporaryPath = path + ".sink." + process.pid + "." + crypto.randomUUID() + ".tmp";
  fs.writeFileSync(temporaryPath, data, { mode: 0o600 });
  fs.renameSync(temporaryPath, path);
}

function flush() {
  if (!dirty) return;
  atomicWrite(outputPath, output);
  atomicWrite(statePath, JSON.stringify({
    version: ${STATE_VERSION},
    totalBytes,
    retainedBytes: output.length,
    updatedAt: Date.now(),
    finishedOffsets,
  }) + "\\n");
  dirty = false;
}

function append(bytes) {
  if (!bytes.length) return;
  totalBytes += bytes.length;
  output = Buffer.concat([output, bytes]);
  if (output.length > maximumBytes) output = output.subarray(output.length - maximumBytes);
  dirty = true;
}

function partialMarkerLength(data) {
  for (let length = Math.min(data.length, marker.length - 1); length > 0; length--) {
    if (data.subarray(data.length - length).equals(marker.subarray(0, length))) return length;
  }
  return 0;
}

// The shell writes this marker when a command finishes. It arrives in byte
// order with pane output, so its offset separates that command's output from
// later output even when the sink flushes after the shell event.
function consume(chunk) {
  let data = Buffer.concat([pending, chunk]);
  pending = Buffer.alloc(0);
  for (;;) {
    const start = data.indexOf(marker);
    if (start < 0) {
      const partial = partialMarkerLength(data);
      append(data.subarray(0, data.length - partial));
      pending = data.subarray(data.length - partial);
      return;
    }
    append(data.subarray(0, start));
    data = data.subarray(start);
    const end = data.indexOf(0x07, marker.length);
    if (end < 0 && data.length < maximumMarkerBytes) {
      pending = data;
      return;
    }
    const generation = end < 0 ? "" : data.subarray(marker.length, end).toString();
    if (end >= 0 && end < maximumMarkerBytes && /^[0-9]+$/.test(generation)) {
      finishedOffsets = [...finishedOffsets.slice(-15), [Number(generation), totalBytes]];
      dirty = true;
      data = data.subarray(end + 1);
    } else {
      append(data.subarray(0, 1));
      data = data.subarray(1);
    }
  }
}

process.stdin.on("data", (chunk) => {
  consume(chunk);
  flush();
});
process.stdin.on("end", () => { append(pending); flush(); process.exit(0); });
process.stdin.on("error", () => process.exit(1));
setInterval(flush, 1000).unref();

function ownerIsAlive() {
  try {
    process.kill(ownerPid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

// Startup recovery only scans the current state directory, so jobs started
// from a throwaway PI_TMUX_JOB_STATE_DIR would otherwise outlive their owner.
let killing = false;
setInterval(() => {
  if (killing || ownerIsAlive()) return;
  killing = true;
  flush();
  require("node:child_process").execFile(
    "tmux",
    ["-S", tmuxSocket, "kill-session", "-t", "=" + sessionName],
    (error) => { if (error) killing = false; },
  );
}, ${OWNER_CHECK_INTERVAL_MS}).unref();
`;
}

export function abortableDelay(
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

export function pollMilliseconds(): number {
	const configured = Number.parseInt(
		process.env.PI_TMUX_JOB_POLL_MS ?? "",
		10,
	);
	return Number.isFinite(configured) && configured >= 10 ? configured : 100;
}

export async function waitForState(
	pi: ExtensionAPI,
	jobId: string,
	predicate: (job: Job) => boolean,
	timeoutMilliseconds: number,
	signal?: AbortSignal,
): Promise<Job> {
	const deadline = Date.now() + timeoutMilliseconds;
	let job = await synchronizeJob(pi, jobId, signal);
	while (!predicate(job) && Date.now() < deadline) {
		await abortableDelay(
			Math.min(pollMilliseconds(), Math.max(1, deadline - Date.now())),
			signal,
		);
		job = await synchronizeJob(pi, jobId, signal);
	}
	if (!predicate(job))
		throw new Error(`Timed out initializing tmux job '${jobId}'`);
	return job;
}

export async function processStartedAt(
	pi: ExtensionAPI,
	pid: number,
): Promise<number | undefined> {
	const result = await pi.exec("ps", ["-o", "lstart=", "-p", String(pid)], {
		timeout: 5_000,
	});
	if (result.code !== 0) return undefined;
	const parsed = Date.parse(result.stdout.trim());
	return Number.isFinite(parsed) ? parsed : undefined;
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

export async function createJob(
	pi: ExtensionAPI,
	params: StartParams,
	signal: AbortSignal | undefined,
	cwd: string,
	ctx: ExtensionContext,
): Promise<{ job: Job; generation: number }> {
	const name = slugify(params.name ?? inferName(params.command));
	const id = `${name}-${randomUUID().slice(0, 8)}`;
	const sessionName = `agent-${id}`;
	const target = `${sessionName}:0.0`;
	const directory = jobDirectory(id);
	const createdAt = Date.now();
	const metadata: JobMetadata = {
		version: STATE_VERSION,
		id,
		name,
		session: sessionName,
		target,
		cwd,
		createdAt,
		owner: {
			sessionId: ctx.sessionManager.getSessionId(),
			sessionFile: sessionFile(ctx),
			pid: process.pid,
			processStartedAt: await processStartedAt(pi, process.pid),
			runtimeToken: RUNTIME_TOKEN,
		},
	};
	const session: SessionState = {
		version: STATE_VERSION,
		state: "starting",
		generation: 0,
		eventOffset: 0,
		updatedAt: createdAt,
	};
	const markerToken = randomUUID().replace(/-/g, "");
	const rcfile = join(directory, "bashrc");
	const outputSink = join(directory, "output-sink.cjs");

	await mkdir(stateRoot(), { recursive: true, mode: 0o700 });
	await mkdir(directory, { recursive: false, mode: 0o700 });
	await Promise.all([
		writeJson(metadataPath(id), metadata),
		writeJson(sessionStatePath(id), session),
		writeJson(outputStatePath(id), {
			version: STATE_VERSION,
			totalBytes: 0,
			retainedBytes: 0,
			updatedAt: createdAt,
		} satisfies OutputState),
		writeFile(commandHistoryPath(id), "", { mode: 0o600 }),
		writeFile(shellEventsPath(id), "", { mode: 0o600 }),
		writeFile(outputPath(id), "", { mode: 0o600 }),
		writeFile(rcfile, controlledShellRc(id, markerToken), { mode: 0o600 }),
		writeFile(outputSink, outputSinkScript(), { mode: 0o700 }),
	]);
	await chmod(outputSink, 0o700);

	let created = false;
	try {
		await runTmux(
			pi,
			[
				"new-session",
				"-d",
				"-s",
				sessionName,
				"-c",
				cwd,
				`exec bash --noprofile --rcfile ${shellQuote(rcfile)} -i`,
			],
			signal,
		);
		created = true;
		await runTmux(
			pi,
			["set-option", "-w", "-t", sessionName, "remain-on-exit", "off"],
			signal,
		);
		const tmuxSocket = (
			await runTmux(
				pi,
				["display-message", "-p", "-t", target, "#{socket_path}"],
				signal,
			)
		).trim();
		await runTmux(
			pi,
			[
				"pipe-pane",
				"-o",
				"-t",
				target,
				[
					process.execPath,
					outputSink,
					outputPath(id),
					outputStatePath(id),
					markerToken,
					String(process.pid),
					tmuxSocket,
					sessionName,
				]
					.map(shellQuote)
					.join(" "),
			],
			signal,
		);
		await waitForState(
			pi,
			id,
			(job) => job.session.state === "idle",
			SHELL_START_TIMEOUT_MS,
			signal,
		);
		const generation = await submitCommand(pi, id, params.command, signal);
		return { job: await synchronizeJob(pi, id, signal), generation };
	} catch (error) {
		if (created) {
			await pi.exec("tmux", ["kill-session", "-t", sessionName], {
				timeout: 10_000,
			});
		}
		const failed: SessionState = {
			...(await readJson<SessionState>(sessionStatePath(id))),
			state: "dead",
			activeGeneration: undefined,
			updatedAt: Date.now(),
			error: error instanceof Error ? error.message : String(error),
		};
		await writeJson(sessionStatePath(id), failed);
		throw error;
	}
}

export const activeSubmissions = new Set<string>();

async function sendPastedCommand(
	pi: ExtensionAPI,
	job: Job,
	command: string,
	signal?: AbortSignal,
): Promise<void> {
	const buffer = `pi-${job.metadata.id}-${randomUUID().slice(0, 8)}`;
	await runTmux(pi, ["set-buffer", "-b", buffer, "--", command], signal);
	try {
		await runTmux(
			pi,
			[
				"paste-buffer",
				"-p",
				"-d",
				"-b",
				buffer,
				"-t",
				job.metadata.target,
			],
			signal,
		);
	} catch (error) {
		await pi.exec("tmux", ["delete-buffer", "-b", buffer], {
			timeout: 10_000,
		});
		throw error;
	}
	await runTmux(
		pi,
		["send-keys", "-t", job.metadata.target, "Enter"],
		signal,
	);
}

export async function submitCommand(
	pi: ExtensionAPI,
	jobId: string,
	command: string,
	signal?: AbortSignal,
): Promise<number> {
	if (!command.trim()) throw new Error("A shell command cannot be blank");
	if (activeSubmissions.has(jobId)) {
		throw new Error(
			`A command submission is already in progress for '${jobId}'`,
		);
	}
	activeSubmissions.add(jobId);
	let expectedGeneration: number | undefined;
	try {
		let job = await withSynchronizationLock(jobId, async () => {
			const current = await synchronizeJobUnlocked(pi, jobId, signal);
			if (current.session.state !== "idle") {
				throw new Error(
					`Tmux job '${jobId}' is ${current.session.state}; commands require an idle shell`,
				);
			}
			expectedGeneration = current.session.generation + 1;
			const session: SessionState = {
				...current.session,
				pendingCommand: { generation: expectedGeneration, command },
				updatedAt: Date.now(),
			};
			await writeJson(sessionStatePath(jobId), session);
			return { ...current, session };
		});
		await sendPastedCommand(pi, job, command, signal);
		job = await waitForState(
			pi,
			jobId,
			(candidate) => candidate.session.generation >= expectedGeneration!,
			COMMAND_START_TIMEOUT_MS,
			signal,
		);
		return expectedGeneration!;
	} catch (error) {
		if (expectedGeneration !== undefined) {
			await withSynchronizationLock(jobId, async () => {
				const job = await loadJob(jobId);
				if (
					job.session.pendingCommand?.generation ===
					expectedGeneration
				) {
					await writeJson(sessionStatePath(jobId), {
						...job.session,
						pendingCommand: undefined,
						updatedAt: Date.now(),
					});
				}
			});
		}
		throw error;
	} finally {
		activeSubmissions.delete(jobId);
	}
}

export function sessionFile(ctx: ExtensionContext): string {
	return ctx.sessionManager.getSessionFile() ?? `ephemeral:${process.pid}`;
}
