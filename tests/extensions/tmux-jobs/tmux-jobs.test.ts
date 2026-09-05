import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, default as test } from "node:test";
import tmuxJobsExtension, {
	jobDirectory,
	TMUX_JOB_WATCH_STATE_EVENT,
} from "../../../nix/pi-coding-agent/extensions/tmux-jobs.ts";
import {
	assertPublicSurface,
	createContext,
	loadExtension,
	type FakePi,
	type TestExtensionContext,
} from "../helpers.ts";

let stateDirectory: string;
const previousStateDirectory = process.env.PI_TMUX_JOB_STATE_DIR;
const previousPollInterval = process.env.PI_TMUX_JOB_POLL_MS;

before(async () => {
	stateDirectory = await mkdtemp(join(tmpdir(), "pi-tmux-jobs-test-"));
	process.env.PI_TMUX_JOB_STATE_DIR = stateDirectory;
	process.env.PI_TMUX_JOB_POLL_MS = "10";
});

after(async () => {
	if (previousStateDirectory === undefined) {
		delete process.env.PI_TMUX_JOB_STATE_DIR;
	} else {
		process.env.PI_TMUX_JOB_STATE_DIR = previousStateDirectory;
	}
	if (previousPollInterval === undefined) {
		delete process.env.PI_TMUX_JOB_POLL_MS;
	} else {
		process.env.PI_TMUX_JOB_POLL_MS = previousPollInterval;
	}
	await rm(stateDirectory, { recursive: true, force: true });
});

type ToolResult = {
	content: Array<{ type: string; text?: string }>;
	details: Record<string, any>;
};

async function executeTool(
	pi: FakePi,
	name: string,
	params: unknown,
	ctx: TestExtensionContext,
): Promise<ToolResult> {
	const tool = pi.tools.get(name);
	assert.ok(tool?.execute, `Expected ${name} to be registered`);
	return (await tool.execute(
		`test-${name}`,
		params,
		AbortSignal.timeout(5_000),
		undefined,
		ctx,
	)) as ToolResult;
}

function successfulTmux(command: string, args: string[]) {
	if (command !== "tmux") {
		return { code: 127, stdout: "", stderr: `${command} not found` };
	}
	if (args[0] === "display-message") {
		return { code: 0, stdout: "0\t\n", stderr: "" };
	}
	if (args[0] === "capture-pane") {
		return { code: 0, stdout: "building\n", stderr: "" };
	}
	return { code: 0, stdout: "", stderr: "" };
}

async function startJob(pi: FakePi, ctx: TestExtensionContext) {
	const result = await executeTool(
		pi,
		"start_tmux_job",
		{ command: "printf 'done\\n'", name: "test-build" },
		ctx,
	);
	return result.details.jobId as string;
}

test("tmux jobs extension registers lifecycle tools and handlers", () => {
	const pi = loadExtension(tmuxJobsExtension);

	assertPublicSurface(pi, {
		tools: [
			"cancel_tmux_job",
			"get_tmux_job_output",
			"get_tmux_job_status",
			"start_tmux_job",
			"wait_for_tmux_job",
			"watch_tmux_job",
		],
		handlers: ["session_shutdown", "session_start"],
	});
	assert.match(
		(pi.tools.get("wait_for_tmux_job") as any).promptGuidelines[0],
		/not bash sleep/,
	);
});

test("start_tmux_job creates durable metadata and an attachable session", async () => {
	const pi = loadExtension(tmuxJobsExtension, successfulTmux);
	const ctx = await createContext();
	const jobId = await startJob(pi, ctx);
	const directory = jobDirectory(jobId);
	const metadata = JSON.parse(
		await readFile(join(directory, "metadata.json"), "utf8"),
	);
	const status = JSON.parse(
		await readFile(join(directory, "status.json"), "utf8"),
	);

	assert.match(jobId, /^test-build-[0-9a-f]{8}$/);
	assert.equal(metadata.cwd, ctx.cwd);
	assert.equal(metadata.session, `agent-${jobId}`);
	assert.equal(metadata.command, undefined);
	assert.equal(status.state, "running");
	assert.equal(
		await readFile(join(directory, "command.sh"), "utf8"),
		"#!/usr/bin/env bash\nprintf 'done\\n'\n",
	);
	assert.match(
		await readFile(join(directory, "runner.sh"), "utf8"),
		/write_status/,
	);
	assert.deepEqual(
		pi.execCalls.slice(0, 4).map((call) => call.args[0]),
		["new-session", "set-option", "respawn-pane", "pipe-pane"],
	);
});

test("wait_for_tmux_job returns terminal status and recent output", async () => {
	const pi = loadExtension(tmuxJobsExtension, successfulTmux);
	const ctx = await createContext();
	const jobId = await startJob(pi, ctx);
	const running = JSON.parse(
		await readFile(join(jobDirectory(jobId), "status.json"), "utf8"),
	);
	await writeFile(
		join(jobDirectory(jobId), "status.json"),
		JSON.stringify({
			...running,
			state: "succeeded",
			finishedAt: Date.now(),
			exitCode: 0,
		}),
	);

	const result = await executeTool(
		pi,
		"wait_for_tmux_job",
		{ job_id: jobId },
		ctx,
	);

	assert.match(result.content[0]?.text ?? "", /succeeded, exit 0/);
	assert.match(result.content[0]?.text ?? "", /Recent output:\nbuilding/);
	assert.equal(result.details.timedOut, false);
});

test("watch_tmux_job persists a watch and resumes the agent on completion", async () => {
	const pi = loadExtension(tmuxJobsExtension, successfulTmux);
	const watchStates: Array<{ sessionFile: string; jobIds: string[] }> = [];
	pi.events.on(TMUX_JOB_WATCH_STATE_EVENT, (state) => {
		watchStates.push(state as { sessionFile: string; jobIds: string[] });
	});
	const ctx = await createContext();
	await pi.emit("session_start", { reason: "startup" }, ctx);
	const jobId = await startJob(pi, ctx);

	const watchResult = await executeTool(
		pi,
		"watch_tmux_job",
		{ job_id: jobId },
		ctx,
	);
	assert.equal(watchResult.details.registered, true);
	assert.match(watchResult.content[0]?.text ?? "", /automatically resume/);
	assert.deepEqual(watchStates.at(-1), {
		sessionFile: ctx.sessionManager.getSessionFile(),
		jobIds: [jobId],
	});

	const running = JSON.parse(
		await readFile(join(jobDirectory(jobId), "status.json"), "utf8"),
	);
	await writeFile(
		join(jobDirectory(jobId), "status.json"),
		JSON.stringify({
			...running,
			state: "failed",
			finishedAt: Date.now(),
			exitCode: 2,
		}),
	);

	const deadline = Date.now() + 2_000;
	while (pi.sentMessages.length === 0 && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	assert.equal(pi.sentMessages.length, 1);
	assert.deepEqual((pi.sentMessages[0] as any).options, {
		deliverAs: "followUp",
		triggerTurn: true,
	});
	assert.match((pi.sentMessages[0] as any).message.content, /failed, exit 2/);
	assert.match(
		(pi.sentMessages[0] as any).message.content,
		/continue the original task/,
	);
	assert.deepEqual(watchStates.at(-1), {
		sessionFile: ctx.sessionManager.getSessionFile(),
		jobIds: [],
	});
	await pi.emit("session_shutdown", { reason: "quit" }, ctx);
	assert.deepEqual(ctx.statuses.at(-1), ["tmux-jobs", undefined]);
});

test("a persisted watch is restored after the Pi session runtime restarts", async () => {
	const firstPi = loadExtension(tmuxJobsExtension, successfulTmux);
	const ctx = await createContext();
	await firstPi.emit("session_start", { reason: "startup" }, ctx);
	const jobId = await startJob(firstPi, ctx);
	await executeTool(firstPi, "watch_tmux_job", { job_id: jobId }, ctx);
	await firstPi.emit("session_shutdown", { reason: "reload" }, ctx);

	const running = JSON.parse(
		await readFile(join(jobDirectory(jobId), "status.json"), "utf8"),
	);
	await writeFile(
		join(jobDirectory(jobId), "status.json"),
		JSON.stringify({
			...running,
			state: "succeeded",
			finishedAt: Date.now(),
			exitCode: 0,
		}),
	);

	const resumedPi = loadExtension(tmuxJobsExtension, successfulTmux);
	await resumedPi.emit("session_start", { reason: "reload" }, ctx);
	const deadline = Date.now() + 2_000;
	while (resumedPi.sentMessages.length === 0 && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 10));
	}

	assert.equal(resumedPi.sentMessages.length, 1);
	assert.match(
		(resumedPi.sentMessages[0] as any).message.content,
		/succeeded, exit 0/,
	);
	await resumedPi.emit("session_shutdown", { reason: "quit" }, ctx);
});
