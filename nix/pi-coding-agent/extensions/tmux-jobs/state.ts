import { appendFile, open, readFile, readdir, stat } from "node:fs/promises";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	commandHistoryPath,
	latestCommandPath,
	metadataPath,
	outputPath,
	outputStatePath,
	readJson,
	sessionStatePath,
	shellEventsPath,
	stateRoot,
	validateJobId,
	writeJson,
} from "./paths.ts";
import type {
	CommandState,
	Job,
	JobMetadata,
	OutputState,
	SessionState,
	ShellEvent,
} from "./types.ts";
import { JOB_ID_PATTERN, OUTPUT_READ_BYTES, STATE_VERSION } from "./types.ts";

export async function loadJob(jobId: string): Promise<Job> {
	validateJobId(jobId);
	try {
		const [metadata, session, latestCommand] = await Promise.all([
			readJson<JobMetadata>(metadataPath(jobId)),
			readJson<SessionState>(sessionStatePath(jobId)),
			readJson<CommandState>(latestCommandPath(jobId)).catch((error) => {
				if ((error as NodeJS.ErrnoException).code === "ENOENT")
					return undefined;
				throw error;
			}),
		]);
		if (
			metadata.version !== STATE_VERSION ||
			session.version !== STATE_VERSION ||
			metadata.id !== jobId
		) {
			throw new Error(
				"unsupported state version; the legacy session must be cleaned up before reuse",
			);
		}
		return { metadata, session, latestCommand };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			throw new Error(`Unknown tmux job '${jobId}'`);
		}
		throw new Error(
			`Unable to load tmux job '${jobId}': ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export async function loadJobs(): Promise<Job[]> {
	let entries;
	try {
		entries = await readdir(stateRoot(), { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const jobs: Job[] = [];
	for (const entry of entries) {
		if (!entry.isDirectory() || !JOB_ID_PATTERN.test(entry.name)) continue;
		try {
			jobs.push(await loadJob(entry.name));
		} catch {
			// Unsupported and malformed directories remain available for diagnosis.
		}
	}
	return jobs;
}

const synchronizationLocks = new Map<string, Promise<void>>();

export async function withSynchronizationLock<T>(
	jobId: string,
	operation: () => Promise<T>,
): Promise<T> {
	const previous = synchronizationLocks.get(jobId) ?? Promise.resolve();
	let release!: () => void;
	const current = new Promise<void>((resolveLock) => {
		release = resolveLock;
	});
	const queued = previous.then(() => current);
	synchronizationLocks.set(jobId, queued);
	await previous;
	try {
		return await operation();
	} finally {
		release();
		if (synchronizationLocks.get(jobId) === queued) {
			synchronizationLocks.delete(jobId);
		}
	}
}

export async function runTmux(
	pi: ExtensionAPI,
	args: string[],
	signal?: AbortSignal,
): Promise<string> {
	const result = await pi.exec("tmux", args, { signal, timeout: 10_000 });
	if (signal?.aborted) throw signal.reason ?? new Error("Cancelled");
	if (result.code !== 0) {
		throw new Error(
			result.stderr.trim() ||
				result.stdout.trim() ||
				`tmux ${args[0] ?? "command"} exited with code ${result.code}`,
		);
	}
	return result.stdout;
}

export async function readOutputState(jobId: string): Promise<OutputState> {
	try {
		return await readJson<OutputState>(outputStatePath(jobId));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		const size = await stat(outputPath(jobId))
			.then((value) => value.size)
			.catch(() => 0);
		return {
			version: STATE_VERSION,
			totalBytes: size,
			retainedBytes: size,
			updatedAt: Date.now(),
		};
	}
}

async function readNewShellEvents(
	jobId: string,
	offset: number,
): Promise<{ events: ShellEvent[]; nextOffset: number }> {
	let buffer: Buffer;
	try {
		buffer = await readFile(shellEventsPath(jobId));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return { events: [], nextOffset: offset };
		}
		throw error;
	}
	if (buffer.length <= offset) return { events: [], nextOffset: offset };
	const unread = buffer.subarray(offset);
	const finalNewline = unread.lastIndexOf(0x0a);
	if (finalNewline < 0) return { events: [], nextOffset: offset };
	const complete = unread.subarray(0, finalNewline + 1).toString("utf8");
	const events: ShellEvent[] = [];
	for (const line of complete.split("\n")) {
		if (!line) continue;
		try {
			const event = JSON.parse(line) as ShellEvent;
			if (
				event.type === "shell_ready" ||
				event.type === "command_started" ||
				event.type === "command_finished" ||
				event.type === "shell_exit"
			) {
				events.push(event);
			}
		} catch {
			// A malformed event is retained in shell-events.jsonl for diagnosis.
		}
	}
	return { events, nextOffset: offset + finalNewline + 1 };
}

export function commandHistoryRecord(
	event: "started" | "finished" | "terminated",
	command: CommandState,
): string {
	return `${JSON.stringify({ version: STATE_VERSION, event, ...command })}\n`;
}

async function markPaneDead(
	job: Job,
	exitCode: number | undefined,
	error: string,
): Promise<Job> {
	if (job.session.state === "dead" || job.session.state === "removed") {
		return job;
	}
	const now = Date.now();
	let latestCommand = job.latestCommand;
	let history = "";
	if (latestCommand && latestCommand.finishedAt === undefined) {
		latestCommand = {
			...latestCommand,
			finishedAt: now,
			...(exitCode === undefined ? {} : { exitCode }),
		};
		history = commandHistoryRecord("terminated", latestCommand);
	}
	const session: SessionState = {
		...job.session,
		state: "dead",
		activeGeneration: undefined,
		updatedAt: now,
		error,
	};
	if (history) {
		await appendFile(commandHistoryPath(job.metadata.id), history, {
			mode: 0o600,
		});
	}
	await Promise.all([
		writeJson(sessionStatePath(job.metadata.id), session),
		...(latestCommand
			? [writeJson(latestCommandPath(job.metadata.id), latestCommand)]
			: []),
	]);
	return { ...job, session, latestCommand };
}

export async function synchronizeJobUnlocked(
	pi: ExtensionAPI,
	jobId: string,
	signal?: AbortSignal,
	checkPane = true,
): Promise<Job> {
	let job = await loadJob(jobId);
	if (job.session.state === "removed") return job;

	const { events, nextOffset } = await readNewShellEvents(
		jobId,
		job.session.eventOffset,
	);
	if (events.length > 0 || nextOffset !== job.session.eventOffset) {
		let session = { ...job.session, eventOffset: nextOffset };
		let latestCommand = job.latestCommand;
		let history = "";
		for (const event of events) {
			const now = Date.now();
			switch (event.type) {
				case "shell_ready":
					if (session.state === "starting") session.state = "idle";
					break;
				case "command_started": {
					if (event.generation <= session.generation) break;
					const pending = session.pendingCommand;
					const command: CommandState = {
						generation: event.generation,
						startedAt: now,
						...(pending?.generation === event.generation
							? { command: pending.command }
							: {}),
					};
					session = {
						...session,
						state: "active",
						generation: event.generation,
						activeGeneration: event.generation,
						pendingCommand: undefined,
						error: undefined,
					};
					latestCommand = command;
					history += commandHistoryRecord("started", command);
					break;
				}
				case "command_finished": {
					if (event.generation < session.generation) break;
					const command: CommandState = {
						...(latestCommand?.generation === event.generation
							? latestCommand
							: { generation: event.generation, startedAt: now }),
						finishedAt: now,
						exitCode: event.exitCode,
					};
					session = {
						...session,
						state: "idle",
						generation: Math.max(
							session.generation,
							event.generation,
						),
						activeGeneration: undefined,
						error: undefined,
					};
					latestCommand = command;
					history += commandHistoryRecord("finished", command);
					break;
				}
				case "shell_exit": {
					if (
						latestCommand &&
						latestCommand.finishedAt === undefined
					) {
						const command = {
							...latestCommand,
							finishedAt: now,
							exitCode: event.exitCode,
						};
						latestCommand = command;
						history += commandHistoryRecord("terminated", command);
					}
					session.state = "dead";
					session.activeGeneration = undefined;
					session.error = "The controlled shell exited.";
					break;
				}
			}
		}
		session.updatedAt = Date.now();
		if (history) {
			await appendFile(commandHistoryPath(jobId), history, {
				mode: 0o600,
			});
		}
		await Promise.all([
			writeJson(sessionStatePath(jobId), session),
			...(latestCommand
				? [writeJson(latestCommandPath(jobId), latestCommand)]
				: []),
		]);
		job = { ...job, session, latestCommand };
	}

	if (
		!checkPane ||
		job.session.state === "dead" ||
		job.session.state === "removed"
	) {
		return job;
	}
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
	if (signal?.aborted) throw signal.reason ?? new Error("Cancelled");
	if (result.code !== 0) {
		return markPaneDead(
			job,
			undefined,
			"The tracked tmux pane no longer exists.",
		);
	}
	const [deadText, exitText] = result.stdout.trim().split("\t");
	if (deadText === "1") {
		const parsed = Number.parseInt(exitText ?? "", 10);
		return markPaneDead(
			job,
			Number.isFinite(parsed) ? parsed : undefined,
			"The controlled shell pane died.",
		);
	}
	return job;
}

export async function synchronizeJob(
	pi: ExtensionAPI,
	jobId: string,
	signal?: AbortSignal,
	checkPane = true,
): Promise<Job> {
	return withSynchronizationLock(jobId, () =>
		synchronizeJobUnlocked(pi, jobId, signal, checkPane),
	);
}

export async function readCommandHistory(
	jobId: string,
): Promise<Map<number, CommandState>> {
	const commands = new Map<number, CommandState>();
	let text: string;
	try {
		text = await readFile(commandHistoryPath(jobId), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return commands;
		throw error;
	}
	for (const line of text.split("\n")) {
		if (!line) continue;
		try {
			const record = JSON.parse(line) as CommandState & {
				event?: string;
			};
			if (
				record.event !== "terminated" &&
				Number.isInteger(record.generation)
			) {
				commands.set(record.generation, {
					...commands.get(record.generation),
					...record,
				});
			}
		} catch {
			// Keep processing later durable records.
		}
	}
	return commands;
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

export async function captureOutput(
	pi: ExtensionAPI,
	job: Job,
	lines: number,
	signal?: AbortSignal,
): Promise<string> {
	if (job.session.state !== "dead" && job.session.state !== "removed") {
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
		if (signal?.aborted) throw signal.reason ?? new Error("Cancelled");
		if (result.code === 0) return cleanOutput(result.stdout, lines);
	}
	return readOutputFile(job.metadata.id, lines);
}

export async function readOutputSince(
	jobId: string,
	offset: number,
): Promise<{ output: string; totalBytes: number }> {
	const outputState = await readOutputState(jobId);
	let buffer: Buffer;
	try {
		buffer = await readFile(outputPath(jobId));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return { output: "", totalBytes: outputState.totalBytes };
		}
		throw error;
	}
	const retainedStart = Math.max(0, outputState.totalBytes - buffer.length);
	const relativeStart = Math.max(0, offset - retainedStart);
	return {
		output: stripVTControlCharacters(
			buffer
				.subarray(Math.min(relativeStart, buffer.length))
				.toString("utf8"),
		).replace(/\r/g, ""),
		totalBytes: outputState.totalBytes,
	};
}
