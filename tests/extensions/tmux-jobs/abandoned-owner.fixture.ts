import { execFile } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createContext, loadExtension } from "../helpers.ts";

// Starts a job from a throwaway state directory and exits without cleanup,
// leaving no state that a later Pi session could scan.
process.env.PI_TMUX_JOB_STATE_DIR = await mkdtemp(
	join(tmpdir(), "pi-tmux-jobs-abandoned-"),
);
const { default: tmuxJobsExtension } =
	await import("../../../nix/pi-coding-agent/extensions/tmux-jobs/index.ts");
const execFileAsync = promisify(execFile);
const pi = loadExtension(tmuxJobsExtension, async (command, args, options) => {
	const typedOptions = options as { signal?: AbortSignal; timeout?: number };
	try {
		const result = await execFileAsync(command, args, {
			encoding: "utf8",
			signal: typedOptions?.signal,
			timeout: typedOptions?.timeout,
		});
		return { code: 0, stdout: result.stdout, stderr: result.stderr };
	} catch (error) {
		const failure = error as Error & { code?: number; stderr?: string };
		return {
			code: typeof failure.code === "number" ? failure.code : 1,
			stdout: "",
			stderr: failure.stderr ?? failure.message,
		};
	}
});
const ctx = await createContext();
await pi.emit("session_start", { reason: "startup" }, ctx);
const tool = pi.tools.get("start_tmux_job");
if (!tool?.execute) throw new Error("start_tmux_job is not registered");
const started = (await tool.execute(
	"abandoned",
	{ command: "sleep 300", name: `abandoned-${process.pid}` },
	AbortSignal.timeout(15_000),
	undefined,
	ctx,
)) as { details: { jobId: string } };
process.stdout.write(
	JSON.stringify({
		jobId: started.details.jobId,
		stateDirectory: process.env.PI_TMUX_JOB_STATE_DIR,
	}),
);
process.exit(0);
