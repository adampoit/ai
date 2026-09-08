import { appendFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { cancelActiveWaits } from "./conditions.ts";
import {
	commandHistoryPath,
	jobDirectory,
	latestCommandPath,
	metadataPath,
	pathExists,
	readJson,
	sessionCleanupPath,
	sessionStatePath,
	stateRoot,
	watchesDirectory,
	writeJson,
} from "./paths.ts";
import { abortableDelay, processStartedAt, sessionFile } from "./shell.ts";
import {
	commandHistoryRecord,
	loadJobs,
	synchronizeJobUnlocked,
	withSynchronizationLock,
} from "./state.ts";
import {
	JOB_ID_PATTERN,
	RUNTIME_TOKEN,
	type Job,
	type JobOwner,
	type SessionState,
} from "./types.ts";

async function removeTmuxSession(pi: ExtensionAPI, job: Job): Promise<void> {
	const result = await pi.exec(
		"tmux",
		["kill-session", "-t", job.metadata.session],
		{ timeout: 10_000 },
	);
	if (result.code === 0) return;
	const exists = await pi.exec(
		"tmux",
		["has-session", "-t", job.metadata.session],
		{ timeout: 10_000 },
	);
	if (exists.code === 0) {
		throw new Error(
			result.stderr.trim() || `Unable to remove ${job.metadata.session}`,
		);
	}
}

export async function cleanupJobSession(
	pi: ExtensionAPI,
	job: Job,
	reason: string,
): Promise<Job> {
	if (job.session.state === "removed") return job;
	cancelActiveWaits(job.metadata.id);
	await removeTmuxSession(pi, job);
	await abortableDelay(50).catch(() => undefined);
	return withSynchronizationLock(job.metadata.id, async () => {
		const current = await synchronizeJobUnlocked(
			pi,
			job.metadata.id,
			undefined,
			false,
		);
		if (current.session.state === "removed") return current;
		const now = Date.now();
		let latestCommand = current.latestCommand;
		if (latestCommand && latestCommand.finishedAt === undefined) {
			latestCommand = {
				...latestCommand,
				finishedAt: now,
				exitCode: 130,
			};
			await appendFile(
				commandHistoryPath(job.metadata.id),
				commandHistoryRecord("terminated", latestCommand),
				{ mode: 0o600 },
			);
		}
		const session: SessionState = {
			...current.session,
			state: "removed",
			activeGeneration: undefined,
			pendingCommand: undefined,
			updatedAt: now,
			error: reason,
		};
		await Promise.all([
			writeJson(sessionStatePath(job.metadata.id), session),
			...(latestCommand
				? [writeJson(latestCommandPath(job.metadata.id), latestCommand)]
				: []),
			writeFile(sessionCleanupPath(job.metadata.id), `${now}\n`, {
				mode: 0o600,
			}),
			rm(watchesDirectory(job.metadata.id), {
				recursive: true,
				force: true,
			}),
		]);
		return { ...current, session, latestCommand };
	});
}

function processIsAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function ownedByContext(job: Job, ctx: ExtensionContext): boolean {
	return (
		job.metadata.owner.sessionId === ctx.sessionManager.getSessionId() ||
		job.metadata.owner.sessionFile === sessionFile(ctx)
	);
}

async function ownerIsDead(
	pi: ExtensionAPI,
	owner: JobOwner,
): Promise<boolean> {
	if (!processIsAlive(owner.pid)) return true;
	if (owner.pid === process.pid && owner.runtimeToken !== RUNTIME_TOKEN)
		return true;
	if (owner.processStartedAt === undefined) return false;
	const currentStart = await processStartedAt(pi, owner.pid);
	return (
		currentStart !== undefined &&
		Math.abs(currentStart - owner.processStartedAt) > 1_000
	);
}

export async function cleanupOrphanSessions(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
): Promise<void> {
	for (const job of await loadJobs()) {
		if (job.session.state === "removed") continue;
		const deadOwner = await ownerIsDead(pi, job.metadata.owner);
		const replacedSession =
			job.metadata.owner.pid === process.pid && !ownedByContext(job, ctx);
		if (!deadOwner && !replacedSession) continue;
		await cleanupJobSession(
			pi,
			job,
			"The owning Pi session is no longer running.",
		);
	}
}

export async function cleanupOwnedSessions(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
): Promise<void> {
	for (const job of await loadJobs()) {
		if (job.session.state !== "removed" && ownedByContext(job, ctx)) {
			await cleanupJobSession(pi, job, "The owning Pi session ended.");
		}
	}
}

export async function migrateLegacyJobs(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
): Promise<void> {
	let entries;
	try {
		entries = await readdir(stateRoot(), { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	for (const entry of entries) {
		if (!entry.isDirectory() || !JOB_ID_PATTERN.test(entry.name)) continue;
		if (
			(await pathExists(sessionStatePath(entry.name))) ||
			(await pathExists(sessionCleanupPath(entry.name)))
		) {
			continue;
		}
		try {
			const legacy = await readJson<{
				version: number;
				session: string;
				ownerPid?: number;
				ownerSessionId?: string;
				ownerSessionFile?: string;
			}>(metadataPath(entry.name));
			if (legacy.version !== 1) continue;
			const status = await readJson<{ state?: string }>(
				join(jobDirectory(entry.name), "status.json"),
			).catch(() => ({ state: undefined }));
			const ownerAlive =
				legacy.ownerPid !== undefined &&
				processIsAlive(legacy.ownerPid);
			const ownedByCurrentSession =
				legacy.ownerSessionId === ctx.sessionManager.getSessionId() ||
				legacy.ownerSessionFile === sessionFile(ctx);
			const legacyCompleted =
				status.state !== undefined && status.state !== "running";
			if (ownerAlive && !ownedByCurrentSession && !legacyCompleted)
				continue;
			await pi.exec("tmux", ["kill-session", "-t", legacy.session], {
				timeout: 10_000,
			});
			await writeFile(
				sessionCleanupPath(entry.name),
				`${Date.now()} legacy\n`,
				{ mode: 0o600 },
			);
		} catch {
			// Legacy state is never allowed to block startup.
		}
	}
}
