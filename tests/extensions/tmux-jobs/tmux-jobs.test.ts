import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { after, before, default as test } from "node:test";
import tmuxJobsExtension, {
	jobDirectory,
	TMUX_JOB_WATCH_STATE_EVENT,
} from "../../../nix/pi-coding-agent/extensions/tmux-jobs/index.ts";
import {
	assertPublicSurface,
	createContext,
	loadExtension,
	type ExecResult,
	type FakePi,
	type TestExtensionContext,
} from "../helpers.ts";

const execFileAsync = promisify(execFile);
let stateDirectory: string;
const previousStateDirectory = process.env.PI_TMUX_JOB_STATE_DIR;
const previousPollInterval = process.env.PI_TMUX_JOB_POLL_MS;

before(async () => {
	stateDirectory = await mkdtemp(join(tmpdir(), "pi-tmux-jobs-test-"));
	process.env.PI_TMUX_JOB_STATE_DIR = stateDirectory;
	process.env.PI_TMUX_JOB_POLL_MS = "20";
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
	onUpdate?: (result: ToolResult) => void,
	timeout = 15_000,
): Promise<ToolResult> {
	const tool = pi.tools.get(name);
	assert.ok(tool?.execute, `Expected ${name} to be registered`);
	return (await tool.execute(
		`test-${name}`,
		params,
		AbortSignal.timeout(timeout),
		onUpdate,
		ctx,
	)) as ToolResult;
}

async function realExec(
	command: string,
	args: string[],
	options: unknown,
): Promise<ExecResult> {
	const typedOptions = options as {
		signal?: AbortSignal;
		timeout?: number;
	};
	try {
		const result = await execFileAsync(command, args, {
			encoding: "utf8",
			maxBuffer: 4 * 1024 * 1024,
			signal: typedOptions?.signal,
			timeout: typedOptions?.timeout,
		});
		return { code: 0, stdout: result.stdout, stderr: result.stderr };
	} catch (error) {
		const failure = error as Error & {
			code?: number | string;
			stdout?: string;
			stderr?: string;
		};
		return {
			code: typeof failure.code === "number" ? failure.code : 1,
			stdout: failure.stdout ?? "",
			stderr: failure.stderr ?? failure.message,
		};
	}
}

async function waitUntil(
	predicate: () => boolean | Promise<boolean>,
	timeout = 3_000,
): Promise<void> {
	const deadline = Date.now() + timeout;
	while (!(await predicate())) {
		if (Date.now() >= deadline)
			throw new Error("Timed out waiting for test state");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

async function hasTmux(): Promise<boolean> {
	return (await realExec("tmux", ["-V"], {})).code === 0;
}

async function cleanupIfPresent(
	pi: FakePi,
	ctx: TestExtensionContext,
	jobId: string | undefined,
): Promise<void> {
	if (!jobId) return;
	await executeTool(pi, "cleanup_tmux_job", { job_id: jobId }, ctx).catch(
		() => undefined,
	);
}

test("tmux jobs extension registers the generation-aware lifecycle tools", () => {
	const pi = loadExtension(tmuxJobsExtension);

	assertPublicSurface(pi, {
		tools: [
			"cancel_tmux_job",
			"cleanup_tmux_job",
			"get_tmux_job_output",
			"get_tmux_job_status",
			"run_tmux_job_command",
			"send_tmux_job_input",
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
	assert.match(
		pi.tools.get("run_tmux_job_command")?.description ?? "",
		/return as soon as.*generation/i,
	);
});

test("controlled shell tracks initial, follow-up, raw, interactive, and cancelled commands", async (t) => {
	if (!(await hasTmux())) return t.skip("tmux is not installed");
	const pi = loadExtension(tmuxJobsExtension, realExec);
	const ctx = await createContext();
	await pi.emit("session_start", { reason: "startup" }, ctx);
	let jobId: string | undefined;
	t.after(async () => {
		await cleanupIfPresent(pi, ctx, jobId);
		await pi.emit("session_shutdown", { reason: "reload" }, ctx);
	});

	const started = await executeTool(
		pi,
		"start_tmux_job",
		{
			command: "printf 'initial\\n'",
			name: `lifecycle-${process.pid}`,
		},
		ctx,
	);
	jobId = String(started.details.jobId);
	assert.equal(started.details.generation, 1);
	assert.match(started.content[0]?.text ?? "", /Command generation: 1/);

	const directory = jobDirectory(jobId);
	const metadata = JSON.parse(
		await readFile(join(directory, "metadata.json"), "utf8"),
	);
	assert.equal(metadata.version, 2);
	assert.equal(metadata.owner.sessionId, ctx.sessionManager.getSessionId());
	assert.equal(metadata.owner.pid, process.pid);
	assert.equal(typeof metadata.owner.runtimeToken, "string");
	assert.match(
		await readFile(join(directory, "bashrc"), "utf8"),
		/command_started/,
	);

	const initialWait = await executeTool(
		pi,
		"wait_for_tmux_job",
		{ job_id: jobId, until: [{ type: "shell_idle", generation: 1 }] },
		ctx,
	);
	assert.equal(initialWait.details.reason, "shell_idle");
	assert.equal(initialWait.details.session.state, "idle");
	assert.equal(initialWait.details.latestCommand.exitCode, 0);

	const followup = await executeTool(
		pi,
		"run_tmux_job_command",
		{
			job_id: jobId,
			command: "printf 'follow-up\\n'; sleep 0.1",
		},
		ctx,
	);
	assert.equal(followup.details.generation, 2);
	const followupWait = await executeTool(
		pi,
		"wait_for_tmux_job",
		{ job_id: jobId, until: [{ type: "shell_idle", generation: 2 }] },
		ctx,
	);
	assert.equal(followupWait.details.reason, "shell_idle");

	const raw = await executeTool(
		pi,
		"send_tmux_job_input",
		{ job_id: jobId, input: "printf 'raw-command\\n'", enter: true },
		ctx,
	);
	assert.equal(raw.details.generation, 3);
	await executeTool(
		pi,
		"wait_for_tmux_job",
		{ job_id: jobId, until: [{ type: "shell_idle", generation: 3 }] },
		ctx,
	);

	const interactive = await executeTool(
		pi,
		"run_tmux_job_command",
		{
			job_id: jobId,
			command:
				"printf 'Answer: '; read -r answer; printf 'got:%s\\n' \"$answer\"",
		},
		ctx,
	);
	assert.equal(interactive.details.generation, 4);
	const answer = await executeTool(
		pi,
		"send_tmux_job_input",
		{ job_id: jobId, input: "yes", enter: true },
		ctx,
	);
	assert.equal(answer.details.generation, undefined);
	const interactiveWait = await executeTool(
		pi,
		"wait_for_tmux_job",
		{ job_id: jobId, until: [{ type: "shell_idle", generation: 4 }] },
		ctx,
	);
	assert.match(interactiveWait.content[0]?.text ?? "", /got:yes/);

	const sleeping = await executeTool(
		pi,
		"run_tmux_job_command",
		{ job_id: jobId, command: "sleep 30" },
		ctx,
	);
	assert.equal(sleeping.details.generation, 5);
	const cancelled = await executeTool(
		pi,
		"cancel_tmux_job",
		{ job_id: jobId },
		ctx,
	);
	assert.equal(cancelled.details.session.state, "idle");
	assert.equal(cancelled.details.latestCommand.generation, 5);
	assert.equal(cancelled.details.latestCommand.exitCode, 130);

	const events = await readFile(
		join(directory, "shell-events.jsonl"),
		"utf8",
	);
	assert.match(events, /"type":"shell_ready"/);
	assert.match(events, /"type":"command_started","generation":5/);
	assert.match(
		events,
		/"type":"command_finished","generation":5,"exitCode":130/,
	);
});

test("controlled shell handles empty input, builtins, command-not-found, and prompt hooks", async (t) => {
	if (!(await hasTmux())) return t.skip("tmux is not installed");
	const pi = loadExtension(tmuxJobsExtension, realExec);
	const ctx = await createContext();
	await pi.emit("session_start", { reason: "startup" }, ctx);
	let jobId: string | undefined;
	t.after(async () => {
		await cleanupIfPresent(pi, ctx, jobId);
		await pi.emit("session_shutdown", { reason: "reload" }, ctx);
	});

	const started = await executeTool(
		pi,
		"start_tmux_job",
		{ command: ":", name: `shell-cases-${process.pid}` },
		ctx,
	);
	jobId = String(started.details.jobId);
	await executeTool(pi, "wait_for_tmux_job", { job_id: jobId }, ctx);

	const empty = await executeTool(
		pi,
		"send_tmux_job_input",
		{ job_id: jobId, input: "", enter: true },
		ctx,
	);
	assert.equal(empty.details.generation, undefined);
	const afterEmpty = await executeTool(
		pi,
		"get_tmux_job_status",
		{ job_id: jobId },
		ctx,
	);
	assert.equal(afterEmpty.details.session.generation, 1);

	const missing = await executeTool(
		pi,
		"run_tmux_job_command",
		{ job_id: jobId, command: "pi_tmux_jobs_missing_command" },
		ctx,
	);
	await executeTool(
		pi,
		"wait_for_tmux_job",
		{ job_id: jobId, until: [{ type: "shell_idle", generation: 2 }] },
		ctx,
	);
	const missingStatus = await executeTool(
		pi,
		"get_tmux_job_status",
		{ job_id: jobId },
		ctx,
	);
	assert.equal(missing.details.generation, 2);
	assert.equal(missingStatus.details.latestCommand.exitCode, 127);

	const promptHook = await executeTool(
		pi,
		"run_tmux_job_command",
		{ job_id: jobId, command: "PROMPT_COMMAND=__pi_precmd" },
		ctx,
	);
	await executeTool(
		pi,
		"wait_for_tmux_job",
		{
			job_id: jobId,
			until: [
				{
					type: "shell_idle",
					generation: promptHook.details.generation,
				},
			],
		},
		ctx,
	);
	const builtin = await executeTool(
		pi,
		"run_tmux_job_command",
		{ job_id: jobId, command: "false" },
		ctx,
	);
	const builtinResult = await executeTool(
		pi,
		"wait_for_tmux_job",
		{
			job_id: jobId,
			until: [
				{ type: "shell_idle", generation: builtin.details.generation },
			],
		},
		ctx,
	);
	assert.equal(builtinResult.details.latestCommand.exitCode, 1);
});

test("multiline commands use one generation, concurrent submissions reject, and force cancellation removes the pane", async (t) => {
	if (!(await hasTmux())) return t.skip("tmux is not installed");
	const pi = loadExtension(tmuxJobsExtension, realExec);
	const ctx = await createContext();
	await pi.emit("session_start", { reason: "startup" }, ctx);
	let jobId: string | undefined;
	t.after(async () => {
		await cleanupIfPresent(pi, ctx, jobId);
		await pi.emit("session_shutdown", { reason: "reload" }, ctx);
	});

	const started = await executeTool(
		pi,
		"start_tmux_job",
		{ command: "true", name: `races-${process.pid}` },
		ctx,
	);
	jobId = String(started.details.jobId);
	await executeTool(pi, "wait_for_tmux_job", { job_id: jobId }, ctx);

	const multiline = await executeTool(
		pi,
		"run_tmux_job_command",
		{
			job_id: jobId,
			command:
				"for value in one two; do\n  printf '%s\\n' \"$value\"\ndone",
		},
		ctx,
	);
	assert.equal(multiline.details.generation, 2);
	await executeTool(
		pi,
		"wait_for_tmux_job",
		{ job_id: jobId, until: [{ type: "shell_idle", generation: 2 }] },
		ctx,
	);
	const historyAfterMultiline = await readFile(
		join(jobDirectory(jobId), "command-history.jsonl"),
		"utf8",
	);
	assert.equal(
		[...historyAfterMultiline.matchAll(/\"event\":\"started\"/g)].length,
		2,
	);

	const submissions = await Promise.allSettled([
		executeTool(
			pi,
			"run_tmux_job_command",
			{ job_id: jobId, command: "sleep 0.2" },
			ctx,
		),
		executeTool(
			pi,
			"run_tmux_job_command",
			{ job_id: jobId, command: "printf 'second\\n'" },
			ctx,
		),
	]);
	assert.equal(
		submissions.filter((result) => result.status === "fulfilled").length,
		1,
	);
	assert.equal(
		submissions.filter((result) => result.status === "rejected").length,
		1,
	);
	await executeTool(
		pi,
		"wait_for_tmux_job",
		{ job_id: jobId, until: [{ type: "shell_idle", generation: 3 }] },
		ctx,
	);

	const stubborn = await executeTool(
		pi,
		"run_tmux_job_command",
		{ job_id: jobId, command: "trap '' INT; sleep 30" },
		ctx,
	);
	assert.equal(stubborn.details.generation, 4);
	const forced = await executeTool(
		pi,
		"cancel_tmux_job",
		{ job_id: jobId, force: true },
		ctx,
	);
	assert.equal(forced.details.session.state, "removed");
	assert.equal(
		(await realExec("tmux", ["has-session", "-t", `agent-${jobId}`], {}))
			.code,
		1,
	);
});

test("output waits match only output produced after registration, including prompts without newlines", async (t) => {
	if (!(await hasTmux())) return t.skip("tmux is not installed");
	const pi = loadExtension(tmuxJobsExtension, realExec);
	const ctx = await createContext();
	await pi.emit("session_start", { reason: "startup" }, ctx);
	let jobId: string | undefined;
	t.after(async () => {
		await cleanupIfPresent(pi, ctx, jobId);
		await pi.emit("session_shutdown", { reason: "reload" }, ctx);
	});

	const started = await executeTool(
		pi,
		"start_tmux_job",
		{
			command: "printf 'old-output\\n'",
			name: `patterns-${process.pid}`,
		},
		ctx,
	);
	jobId = String(started.details.jobId);
	await executeTool(pi, "wait_for_tmux_job", { job_id: jobId }, ctx);

	const timeout = await executeTool(
		pi,
		"wait_for_tmux_job",
		{
			job_id: jobId,
			until: [{ type: "output_matches", pattern: "old-output" }],
			timeout_seconds: 1,
		},
		ctx,
	);
	assert.equal(timeout.details.reason, "timeout");
	assert.match(timeout.content[0]?.text ?? "", /does not mean.*completed/i);

	const historicalUpdates: ToolResult[] = [];
	const historicalMatch = await executeTool(
		pi,
		"wait_for_tmux_job",
		{
			job_id: jobId,
			until: [
				{
					type: "output_matches",
					pattern: "old-output",
					historical: true,
				},
			],
		},
		ctx,
		(update) => historicalUpdates.push(update),
	);
	assert.equal(historicalMatch.details.reason, "output_match");
	assert.match(
		historicalUpdates.at(-1)?.content[0]?.text ?? "",
		/old-output/,
	);

	const promptCommand = await executeTool(
		pi,
		"run_tmux_job_command",
		{
			job_id: jobId,
			command:
				"printf 'starting\\n'; read -r ready; printf 'Continue? [y/N]'; read -r answer; printf 'answer=%s\\n' \"$answer\"",
		},
		ctx,
	);
	const updates: ToolResult[] = [];
	const promptWaitPromise = executeTool(
		pi,
		"wait_for_tmux_job",
		{
			job_id: jobId,
			until: [
				{
					type: "output_matches",
					pattern: "Continue? [y/N]",
					mode: "literal",
					generation: promptCommand.details.generation,
				},
			],
		},
		ctx,
		(update) => updates.push(update),
	);
	await waitUntil(() =>
		updates.some((update) =>
			/starting/.test(update.content[0]?.text ?? ""),
		),
	);
	await executeTool(
		pi,
		"send_tmux_job_input",
		{ job_id: jobId, input: "", enter: true },
		ctx,
	);
	const promptWait = await promptWaitPromise;
	assert.equal(promptWait.details.reason, "output_match");
	const visibleUpdates = updates.filter(
		(update) => update.content.length > 0,
	);
	assert.ok(visibleUpdates.length >= 2);
	assert.ok(
		visibleUpdates.some((update) =>
			/starting/.test(update.content[0]?.text ?? ""),
		),
	);
	assert.ok(
		visibleUpdates.some((update) =>
			(update.content[0]?.text ?? "").includes("Continue? [y/N]"),
		),
	);
	assert.equal(promptWait.details.session.state, "active");

	await executeTool(
		pi,
		"send_tmux_job_input",
		{ job_id: jobId, input: "y", enter: true },
		ctx,
	);
	await executeTool(
		pi,
		"wait_for_tmux_job",
		{
			job_id: jobId,
			until: [
				{
					type: "shell_idle",
					generation: promptCommand.details.generation,
				},
			],
		},
		ctx,
	);
});

test("output waits exclude a finished command's output and keep markers out of durable output", async (t) => {
	if (!(await hasTmux())) return t.skip("tmux is not installed");
	const pi = loadExtension(tmuxJobsExtension, realExec);
	const ctx = await createContext();
	await pi.emit("session_start", { reason: "startup" }, ctx);
	let jobId: string | undefined;
	t.after(async () => {
		await cleanupIfPresent(pi, ctx, jobId);
		await pi.emit("session_shutdown", { reason: "reload" }, ctx);
	});

	const started = await executeTool(
		pi,
		"start_tmux_job",
		{
			command: "sleep 0.3; printf 'first-output\\n'",
			name: `markers-${process.pid}`,
		},
		ctx,
	);
	jobId = String(started.details.jobId);
	const first = await executeTool(
		pi,
		"wait_for_tmux_job",
		{
			job_id: jobId,
			until: [
				{
					type: "output_matches",
					pattern: "first-output",
					generation: started.details.generation,
				},
			],
			timeout_seconds: 5,
		},
		ctx,
	);
	assert.equal(first.details.reason, "output_match");

	const second = await executeTool(
		pi,
		"run_tmux_job_command",
		{
			job_id: jobId,
			command: "sleep 0.2; printf 'second-output\\n'",
		},
		ctx,
	);
	await executeTool(
		pi,
		"wait_for_tmux_job",
		{
			job_id: jobId,
			until: [
				{ type: "shell_idle", generation: second.details.generation },
			],
		},
		ctx,
	);
	const stale = await executeTool(
		pi,
		"wait_for_tmux_job",
		{
			job_id: jobId,
			until: [{ type: "output_matches", pattern: "second-output" }],
			timeout_seconds: 1,
		},
		ctx,
	);
	assert.equal(stale.details.reason, "timeout");

	const output = await readFile(
		join(jobDirectory(jobId), "output.log"),
		"utf8",
	);
	assert.match(output, /second-output/);
	assert.doesNotMatch(output, /\x1b\]7770;/);
	const state = JSON.parse(
		await readFile(join(jobDirectory(jobId), "output-state.json"), "utf8"),
	);
	assert.deepEqual(
		state.finishedOffsets.map(([generation]: [number]) => generation),
		[1, 2],
	);
});

test("persistent watches survive reload, update the widget, and trigger exactly once", async (t) => {
	if (!(await hasTmux())) return t.skip("tmux is not installed");
	const firstPi = loadExtension(tmuxJobsExtension, realExec);
	const ctx = await createContext();
	const watchStates: Array<{ sessionFile: string; jobIds: string[] }> = [];
	firstPi.events.on(TMUX_JOB_WATCH_STATE_EVENT, (state) => {
		watchStates.push(state as { sessionFile: string; jobIds: string[] });
	});
	await firstPi.emit("session_start", { reason: "startup" }, ctx);
	let jobId: string | undefined;
	let resumedPi: FakePi | undefined;
	t.after(async () => {
		await cleanupIfPresent(resumedPi ?? firstPi, ctx, jobId);
		if (resumedPi) {
			await resumedPi.emit("session_shutdown", { reason: "reload" }, ctx);
		} else {
			await firstPi.emit("session_shutdown", { reason: "reload" }, ctx);
		}
	});

	const started = await executeTool(
		firstPi,
		"start_tmux_job",
		{
			command: "sleep 0.4; printf 'watched\\n'",
			name: `watch-${process.pid}`,
		},
		ctx,
	);
	jobId = String(started.details.jobId);
	const watched = await executeTool(
		firstPi,
		"watch_tmux_job",
		{
			job_id: jobId,
			until: [
				{ type: "shell_idle", generation: started.details.generation },
			],
		},
		ctx,
	);
	assert.equal(watched.details.registered, true);
	assert.deepEqual(watchStates.at(-1)?.jobIds, [jobId]);
	assert.ok(
		ctx.widgets.some(
			([key, widget]) => key === "tmux-jobs-watch" && widget,
		),
	);

	await firstPi.emit("session_shutdown", { reason: "reload" }, ctx);
	const hasSession = await realExec(
		"tmux",
		["has-session", "-t", `agent-${jobId}`],
		{},
	);
	assert.equal(hasSession.code, 0);

	resumedPi = loadExtension(tmuxJobsExtension, realExec);
	await resumedPi.emit("session_start", { reason: "reload" }, ctx);
	await waitUntil(() => resumedPi!.sentMessages.length === 1);
	assert.deepEqual((resumedPi.sentMessages[0] as any).options, {
		deliverAs: "followUp",
		triggerTurn: true,
	});
	assert.match(
		(resumedPi.sentMessages[0] as any).message.content,
		/shell_idle/,
	);
	await new Promise((resolve) => setTimeout(resolve, 150));
	assert.equal(resumedPi.sentMessages.length, 1);
	assert.deepEqual(ctx.statuses.at(-1), ["tmux-jobs", undefined]);
	assert.deepEqual(ctx.widgets.at(-1)?.slice(0, 2), [
		"tmux-jobs-watch",
		undefined,
	]);
});

test("explicit cleanup cancels a blocking wait without fabricating shell idleness", async (t) => {
	if (!(await hasTmux())) return t.skip("tmux is not installed");
	const pi = loadExtension(tmuxJobsExtension, realExec);
	const ctx = await createContext();
	await pi.emit("session_start", { reason: "startup" }, ctx);
	let jobId: string | undefined;
	t.after(async () => {
		await cleanupIfPresent(pi, ctx, jobId);
		await pi.emit("session_shutdown", { reason: "reload" }, ctx);
	});

	const started = await executeTool(
		pi,
		"start_tmux_job",
		{ command: "sleep 30", name: `wait-cleanup-${process.pid}` },
		ctx,
	);
	jobId = String(started.details.jobId);
	const waiting = executeTool(
		pi,
		"wait_for_tmux_job",
		{
			job_id: jobId,
			until: [
				{ type: "shell_idle", generation: started.details.generation },
			],
		},
		ctx,
	);
	await new Promise((resolve) => setTimeout(resolve, 100));
	await executeTool(pi, "cleanup_tmux_job", { job_id: jobId }, ctx);
	const result = await waiting;
	assert.equal(result.details.reason, "cancelled");
	assert.notEqual(result.details.reason, "shell_idle");
});

test("cleanup is idempotent, retains bounded output, and removes the tmux session", async (t) => {
	if (!(await hasTmux())) return t.skip("tmux is not installed");
	const pi = loadExtension(tmuxJobsExtension, realExec);
	const ctx = await createContext();
	await pi.emit("session_start", { reason: "startup" }, ctx);
	let jobId: string | undefined;
	t.after(async () => {
		await cleanupIfPresent(pi, ctx, jobId);
		await pi.emit("session_shutdown", { reason: "reload" }, ctx);
	});

	const started = await executeTool(
		pi,
		"start_tmux_job",
		{
			command: "yes x | head -c 1100000",
			name: `bounded-${process.pid}`,
		},
		ctx,
		undefined,
		30_000,
	);
	jobId = String(started.details.jobId);
	await executeTool(
		pi,
		"wait_for_tmux_job",
		{ job_id: jobId },
		ctx,
		undefined,
		30_000,
	);
	await new Promise((resolve) => setTimeout(resolve, 100));
	const firstCleanup = await executeTool(
		pi,
		"cleanup_tmux_job",
		{ job_id: jobId },
		ctx,
	);
	const secondCleanup = await executeTool(
		pi,
		"cleanup_tmux_job",
		{ job_id: jobId },
		ctx,
	);
	assert.equal(firstCleanup.details.session.state, "removed");
	assert.equal(secondCleanup.details.session.state, "removed");
	assert.ok(
		(await stat(join(jobDirectory(jobId), "output.log"))).size <=
			1024 * 1024,
	);
	assert.ok(
		(await stat(join(jobDirectory(jobId), "command-history.jsonl"))).size >
			0,
	);
	assert.equal(
		(await realExec("tmux", ["has-session", "-t", `agent-${jobId}`], {}))
			.code,
		1,
	);
});

test("non-reload Pi session shutdown reasons clean owned tmux sessions", async (t) => {
	if (!(await hasTmux())) return t.skip("tmux is not installed");
	const pi = loadExtension(tmuxJobsExtension, realExec);
	const ctx = await createContext();
	const reasons = ["quit", "new", "resume", "fork"] as const;
	for (const reason of reasons) {
		await pi.emit("session_start", { reason: "startup" }, ctx);
		const started = await executeTool(
			pi,
			"start_tmux_job",
			{ command: "sleep 30", name: `${reason}-${process.pid}` },
			ctx,
		);
		const jobId = String(started.details.jobId);
		await pi.emit("session_shutdown", { reason }, ctx);
		const state = JSON.parse(
			await readFile(
				join(jobDirectory(jobId), "session-state.json"),
				"utf8",
			),
		);
		assert.equal(state.state, "removed");
		assert.equal(
			(
				await realExec(
					"tmux",
					["has-session", "-t", `agent-${jobId}`],
					{},
				)
			).code,
			1,
		);
	}
});

test("a job ends its own tmux session when its owner exits without cleanup", async (t) => {
	if (!(await hasTmux())) return t.skip("tmux is not installed");
	const { stdout } = await execFileAsync(
		process.execPath,
		[
			"--import",
			"tsx",
			join(import.meta.dirname, "abandoned-owner.fixture.ts"),
		],
		{ encoding: "utf8", timeout: 30_000 },
	);
	const abandoned = JSON.parse(stdout) as {
		jobId: string;
		stateDirectory: string;
	};
	const session = `agent-${abandoned.jobId}`;
	t.after(async () => {
		await realExec("tmux", ["kill-session", "-t", `=${session}`], {});
		await rm(abandoned.stateDirectory, { recursive: true, force: true });
	});
	await waitUntil(
		async () =>
			(await realExec("tmux", ["has-session", "-t", `=${session}`], {}))
				.code !== 0,
		10_000,
	);
});

test("startup reclaims a dead owner but leaves a demonstrably live foreign owner alone", async (t) => {
	if (!(await hasTmux())) return t.skip("tmux is not installed");
	const pi = loadExtension(tmuxJobsExtension, realExec);
	const ctx = await createContext();
	await pi.emit("session_start", { reason: "startup" }, ctx);
	let jobId: string | undefined;
	t.after(async () => {
		await cleanupIfPresent(pi, ctx, jobId);
		await pi.emit("session_shutdown", { reason: "reload" }, ctx);
	});

	const started = await executeTool(
		pi,
		"start_tmux_job",
		{ command: "sleep 30", name: `owner-${process.pid}` },
		ctx,
	);
	jobId = String(started.details.jobId);
	const path = join(jobDirectory(jobId), "metadata.json");
	const metadata = JSON.parse(await readFile(path, "utf8"));
	await writeFile(
		path,
		`${JSON.stringify({
			...metadata,
			owner: {
				...metadata.owner,
				pid: 2_147_483_647,
				processStartedAt: undefined,
			},
		})}\n`,
	);
	await pi.emit("session_start", { reason: "startup" }, ctx);
	const reclaimed = JSON.parse(
		await readFile(join(jobDirectory(jobId), "session-state.json"), "utf8"),
	);
	assert.equal(reclaimed.state, "removed");

	const foreign = await executeTool(
		pi,
		"start_tmux_job",
		{ command: "sleep 30", name: `foreign-${process.pid}` },
		ctx,
	);
	jobId = String(foreign.details.jobId);
	const foreignPath = join(jobDirectory(jobId), "metadata.json");
	const foreignMetadata = JSON.parse(await readFile(foreignPath, "utf8"));
	await writeFile(
		foreignPath,
		`${JSON.stringify({
			...foreignMetadata,
			owner: {
				...foreignMetadata.owner,
				pid: 1,
				processStartedAt: undefined,
				runtimeToken: "foreign-runtime",
				sessionId: "foreign-session",
				sessionFile: "/foreign/session.json",
			},
		})}\n`,
	);
	await pi.emit("session_start", { reason: "startup" }, ctx);
	assert.equal(
		(await realExec("tmux", ["has-session", "-t", `agent-${jobId}`], {}))
			.code,
		0,
	);
});
