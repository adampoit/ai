import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { JOB_ID_PATTERN } from "./types.ts";

export function stateRoot(): string {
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

export function metadataPath(jobId: string): string {
	return join(jobDirectory(jobId), "metadata.json");
}

export function sessionStatePath(jobId: string): string {
	return join(jobDirectory(jobId), "session-state.json");
}

export function commandHistoryPath(jobId: string): string {
	return join(jobDirectory(jobId), "command-history.jsonl");
}

export function latestCommandPath(jobId: string): string {
	return join(jobDirectory(jobId), "latest-command.json");
}

export function shellEventsPath(jobId: string): string {
	return join(jobDirectory(jobId), "shell-events.jsonl");
}

export function outputPath(jobId: string): string {
	return join(jobDirectory(jobId), "output.log");
}

export function outputStatePath(jobId: string): string {
	return join(jobDirectory(jobId), "output-state.json");
}

export function sessionCleanupPath(jobId: string): string {
	return join(jobDirectory(jobId), "session-cleaned");
}

export function watchesDirectory(jobId: string): string {
	return join(jobDirectory(jobId), "watches");
}

export function watchPath(jobId: string, sessionFile: string): string {
	const key = createHash("sha256").update(sessionFile).digest("hex");
	return join(watchesDirectory(jobId), `${key}.json`);
}

export function validateJobId(jobId: string): void {
	if (!JOB_ID_PATTERN.test(jobId)) {
		throw new Error(`Invalid job ID '${jobId}'`);
	}
}

export async function writeJson(path: string, value: unknown): Promise<void> {
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
	await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, {
		mode: 0o600,
	});
	await rename(temporaryPath, path);
}

export async function readJson<T>(path: string): Promise<T> {
	return JSON.parse(await readFile(path, "utf8")) as T;
}

export async function pathExists(path: string): Promise<boolean> {
	return stat(path)
		.then(() => true)
		.catch(() => false);
}
