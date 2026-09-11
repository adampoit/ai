import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import type { CompactOptions } from "@earendil-works/pi-coding-agent";
import idleCompactionExtension from "../../../nix/pi-coding-agent/extensions/idle-compaction.ts";
import {
	assertPublicSurface,
	createContext,
	loadExtension,
	type FakePi,
	type TestExtensionContext,
} from "../helpers.ts";

const SHORT_IDLE_MINUTES = 0.001;

function wait(milliseconds: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function configuredContext(
	idleCompaction: Record<string, unknown> | boolean = {
		idleMinutes: SHORT_IDLE_MINUTES,
		minContextTokens: 1,
	},
): Promise<TestExtensionContext> {
	const ctx = await createContext();
	await mkdir(path.join(ctx.cwd, ".pi"), { recursive: true });
	await writeFile(
		path.join(ctx.cwd, ".pi", "settings.json"),
		JSON.stringify({ idleCompaction }),
	);
	ctx.sessionManager.getBranch = () =>
		[
			{ type: "message", id: "user", message: { role: "user" } },
			{
				type: "message",
				id: "assistant",
				message: { role: "assistant" },
			},
		] as never;
	return ctx;
}

async function withIsolatedAgentDir<T>(fn: () => Promise<T>): Promise<T> {
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = await mkdtemp(
		path.join(tmpdir(), "pi-idle-compaction-test-"),
	);
	try {
		return await fn();
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	}
}

function compactSpy(ctx: TestExtensionContext): {
	calls: CompactOptions[];
} {
	const calls: CompactOptions[] = [];
	ctx.compact = (options) => {
		calls.push(options ?? {});
	};
	return { calls };
}

async function shutdown(pi: FakePi, ctx: TestExtensionContext): Promise<void> {
	await pi.emit("session_shutdown", { reason: "quit" }, ctx);
}

test("idle-compaction extension registers its lifecycle handlers", () => {
	const pi = loadExtension(idleCompactionExtension);

	assertPublicSurface(pi, {
		handlers: [
			"agent_settled",
			"agent_start",
			"input",
			"model_select",
			"session_before_compact",
			"session_compact",
			"session_shutdown",
			"session_start",
			"session_tree",
			"user_bash",
		],
	});
});

test("idle compaction runs after a configured idle period", async () =>
	await withIsolatedAgentDir(async () => {
		const pi = loadExtension(idleCompactionExtension);
		const ctx = await configuredContext();
		const { calls } = compactSpy(ctx);

		await pi.emit("session_start", { reason: "startup" }, ctx);
		await wait(90);

		assert.equal(calls.length, 1);
		assert.deepEqual(
			ctx.notifications.map(({ message, level }) => ({ message, level })),
			[
				{
					message:
						"[idle-compaction] compacting the idle session before the prompt cache expires",
					level: "info",
				},
			],
		);

		calls[0]?.onComplete?.({} as never);
		assert.deepEqual(ctx.notifications.at(-1), {
			message: "[idle-compaction] idle compaction completed",
			level: "info",
		});
		await shutdown(pi, ctx);
	}));

test("idle compaction uses the current provider's configured timeout", async () =>
	await withIsolatedAgentDir(async () => {
		const pi = loadExtension(idleCompactionExtension);
		const ctx = await configuredContext({
			idleMinutes: 1,
			providerIdleMinutes: {
				openai: SHORT_IDLE_MINUTES,
			},
			minContextTokens: 1,
		});
		ctx.model = { provider: "openai", id: "test-model" };
		const { calls } = compactSpy(ctx);

		await pi.emit("session_start", { reason: "startup" }, ctx);
		await wait(90);

		assert.equal(calls.length, 1);
		await shutdown(pi, ctx);
	}));

test("idle compaction waits for new activity after compacting", async () =>
	await withIsolatedAgentDir(async () => {
		const pi = loadExtension(idleCompactionExtension);
		const ctx = await configuredContext();
		const { calls } = compactSpy(ctx);

		await pi.emit("session_start", { reason: "startup" }, ctx);
		await wait(90);
		assert.equal(calls.length, 1);

		await pi.emit(
			"session_compact",
			{ reason: "manual", fromExtension: false },
			{ ...ctx },
		);
		calls[0]?.onComplete?.({} as never);
		await wait(90);
		assert.equal(calls.length, 1);

		await pi.emit(
			"input",
			{ text: "continue", source: "interactive" },
			{ ...ctx },
		);
		await pi.emit("agent_settled", {}, { ...ctx });
		await wait(90);
		assert.equal(calls.length, 2);
		await shutdown(pi, ctx);
	}));

test("idle compaction defers while the editor contains a draft", async () =>
	await withIsolatedAgentDir(async () => {
		const pi = loadExtension(idleCompactionExtension);
		const ctx = await configuredContext();
		const { calls } = compactSpy(ctx);
		ctx.editorText = "draft prompt";

		await pi.emit("session_start", { reason: "startup" }, ctx);
		await wait(90);
		assert.equal(calls.length, 0);

		ctx.editorText = "";
		await wait(90);
		assert.equal(calls.length, 1);
		await shutdown(pi, ctx);
	}));

test("idle compaction can be disabled in settings", async () =>
	await withIsolatedAgentDir(async () => {
		const pi = loadExtension(idleCompactionExtension);
		const ctx = await configuredContext(false);
		const { calls } = compactSpy(ctx);

		await pi.emit("session_start", { reason: "startup" }, ctx);
		await wait(90);

		assert.equal(calls.length, 0);
		await shutdown(pi, ctx);
	}));
