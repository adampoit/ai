import { unlink } from "node:fs/promises";
import { readJson, watchPath, writeJson } from "./paths.ts";
import { loadJobs } from "./state.ts";
import {
	STATE_VERSION,
	WATCH_STATUS_KEY,
	WATCH_WIDGET_KEY,
	type WatchRegistration,
	type WatchRuntime,
} from "./types.ts";

export async function registerWatch(
	registration: WatchRegistration,
): Promise<void> {
	await writeJson(
		watchPath(registration.jobId, registration.sessionFile),
		registration,
	);
}

export async function removeWatch(
	jobId: string,
	currentSessionFile: string,
): Promise<void> {
	await unlink(watchPath(jobId, currentSessionFile)).catch((error) => {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	});
}

export async function restoreWatches(
	currentSessionFile: string,
): Promise<Map<string, WatchRegistration>> {
	const restored = new Map<string, WatchRegistration>();
	for (const job of await loadJobs()) {
		try {
			const registration = await readJson<WatchRegistration>(
				watchPath(job.metadata.id, currentSessionFile),
			);
			if (
				registration.version === STATE_VERSION &&
				registration.jobId === job.metadata.id &&
				registration.sessionFile === currentSessionFile
			) {
				restored.set(job.metadata.id, registration);
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	return restored;
}

export function updateWatchUi(runtime: WatchRuntime): void {
	const count = runtime.registrations.size;
	if (count === 0 && runtime.timer) {
		clearInterval(runtime.timer);
		runtime.timer = undefined;
	}
	if (!runtime.context?.hasUI) return;
	runtime.context.ui.setStatus(
		WATCH_STATUS_KEY,
		count === 0
			? undefined
			: `${count} tmux watch${count === 1 ? "" : "es"}`,
	);
	if (count === 0) {
		runtime.context.ui.setWidget(WATCH_WIDGET_KEY, undefined);
		return;
	}
	const lines: string[] = [];
	for (const [jobId] of runtime.registrations) {
		lines.push(`Watching tmux job ${jobId}`);
		const output = runtime.outputs.get(jobId);
		if (output) lines.push(...output.split("\n").slice(-8));
		lines.push(`Attach: tmux attach -t agent-${jobId}`);
	}
	runtime.context.ui.setWidget(WATCH_WIDGET_KEY, lines, {
		placement: "belowEditor",
	});
}
