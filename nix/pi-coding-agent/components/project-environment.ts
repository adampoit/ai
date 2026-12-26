import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";

// The first load of a project's Nix shell can download its tools.
const LOAD_TIMEOUT_MS = 5 * 60_000;

/** The shell from Pi's settings, which may load the project's own tools. */
export function projectShell(pi: ExtensionAPI): string | undefined {
	return pi.getSettings().shellPath?.replace(/^~(?=\/|$)/, homedir());
}

/**
 * The environment that commands get in `cwd`. Pi's own environment lacks the
 * project's tools when `shellPath` is what loads them.
 */
export async function loadProjectEnvironment(
	pi: ExtensionAPI,
	cwd: string,
): Promise<NodeJS.ProcessEnv | undefined> {
	const shell = projectShell(pi);
	if (!shell) return undefined;
	const result = await pi.exec(shell, ["-c", "env -0"], {
		cwd,
		timeout: LOAD_TIMEOUT_MS,
	});
	if (result.code !== 0) return undefined;
	const environment: NodeJS.ProcessEnv = {};
	for (const entry of result.stdout.split("\0")) {
		const separator = entry.indexOf("=");
		if (separator > 0)
			environment[entry.slice(0, separator)] = entry.slice(separator + 1);
	}
	return environment.PATH ? environment : undefined;
}

/** Stops waiting on abort, but leaves the work running for its other callers. */
export async function untilAborted<T>(
	work: Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	if (!signal) return await work;
	signal.throwIfAborted();
	let abort = () => {};
	const aborted = new Promise<never>((_resolve, reject) => {
		abort = () => reject(signal.reason);
		signal.addEventListener("abort", abort, { once: true });
	});
	try {
		return await Promise.race([work, aborted]);
	} finally {
		signal.removeEventListener("abort", abort);
	}
}
