import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import footerExtension from "../../../nix/pi-coding-agent/extensions/footer.ts";
import {
	gruvbox,
	sgrBg,
	sgrFg,
	stripAnsi,
} from "../../../nix/pi-coding-agent/components/ui/index.ts";
import { fakeClaude } from "../claude-fixture.ts";
import {
	assertPublicSurface,
	createContext,
	loadExtension,
} from "../helpers.ts";

test("footer extension registers its public surface", () => {
	const pi = loadExtension(footerExtension);

	assertPublicSurface(pi, {
		handlers: [
			"agent_end",
			"before_agent_start",
			"before_provider_request",
			"message_end",
			"session_start",
		],
	});
});

test("footer extension installs a footer during session start", async () => {
	const pi = loadExtension(footerExtension);
	const ctx = await createContext();

	await pi.emit("session_start", { reason: "startup" }, ctx);

	assert.equal(ctx.footers.length, 1);
	assert.equal(typeof ctx.footers[0], "function");
});

test("footer renders project, branch, status, context, model, cost, cache, and turn throughput", async (t) => {
	let now = 1_000;
	t.mock.method(performance, "now", () => now);

	const pi = loadExtension(footerExtension);
	const ctx = await createContext({
		model: { provider: "copilot", id: "test-model" },
		sessionManager: {
			getEntries: () => [
				{
					type: "message",
					message: {
						role: "assistant",
						usage: {
							input: 1_000,
							cacheRead: 5_000,
							cacheWrite: 100,
							cost: { total: 0.1234 },
						},
					},
				},
			],
			getBranch: () => [
				{ type: "thinking_level_change", thinkingLevel: "medium" },
			],
			getLeafId: () => "leaf-1",
			getSessionId: () => "session-1",
			getSessionFile: () => "session.json",
			getEntry: () => undefined,
		},
	});

	ctx.getContextUsage = () => ({
		percent: 80,
		contextWindow: 200_000,
	});
	await pi.emit("session_start", { reason: "startup" }, ctx);
	const footerFactory = ctx.footers[0] as any;
	let renderRequests = 0;
	const footer = footerFactory(
		{
			requestRender() {
				renderRequests++;
			},
		},
		ctx.ui.theme,
		{
			onBranchChange: () => () => {},
			getGitBranch: () => "feature/test-footer",
			getExtensionStatuses: () => new Map([["lsp", "lsp: ✓ ts"]]),
			getAvailableProviderCount: () => 2,
		},
	);

	await pi.emit("before_agent_start", {}, ctx);
	const rendersAfterReset = renderRequests;
	await pi.emit("before_provider_request", { payload: {} }, ctx);
	now = 2_000;
	await pi.emit(
		"message_end",
		{
			message: {
				role: "assistant",
				usage: { output: 10 },
			},
		},
		ctx,
	);
	assert.ok(renderRequests > rendersAfterReset);
	assert.ok(footer.render(200).join("\n").includes("10.0 t/s"));

	now = 3_000;
	await pi.emit("before_provider_request", { payload: {} }, ctx);
	now = 5_000;
	await pi.emit(
		"message_end",
		{
			message: {
				role: "assistant",
				usage: { output: 40 },
			},
		},
		ctx,
	);

	const output = footer.render(200).join("\n");
	const plainOutput = stripAnsi(output);
	assert.ok(plainOutput.includes("lsp ✓1"), plainOutput);
	assert.ok(
		plainOutput.includes(
			"hit 82.0% · 16.7 t/s · 80%/200k  copilot/test-model",
		),
		plainOutput,
	);
	assert.ok(output.includes(sgrBg(gruvbox.orange)), output);
	assert.ok(
		output.includes(`${sgrFg(gruvbox.brightYellow)}80%/200k`),
		output,
	);
	assert.ok(!output.includes(`${sgrFg(gruvbox.brightYellow)} · `), output);
	assert.ok(output.includes(ctx.cwd), output);
	assert.ok(output.includes("feature/test-footer"), output);
	assert.ok(output.includes("lsp"), output);
	assert.ok(output.includes("80%/200k"), output);
	assert.ok(output.includes("copilot/test-model • medium"), output);
	assert.ok(output.includes("$0.123"), output);
	assert.ok(!output.includes("R5.0k"), output);
	assert.ok(!output.includes("W100"), output);
	assert.ok(!output.includes("CH82.0%"), output);
	assert.ok(output.includes("hit 82.0%"), output);
	assert.ok(output.includes("16.7 t/s"), output);

	await pi.emit("before_agent_start", {}, ctx);
	assert.ok(!footer.render(200).join("\n").includes("t/s"));
	footer.dispose();
});

test("footer always includes the provider regardless of available provider count", async () => {
	for (const providerCount of [0, 1, 2]) {
		const pi = loadExtension(footerExtension);
		const ctx = await createContext({
			model: { provider: "example-provider", id: "test-model" },
		});
		await pi.emit("session_start", { reason: "startup" }, ctx);
		const footerFactory = ctx.footers[0] as any;
		const footer = footerFactory({ requestRender() {} }, ctx.ui.theme, {
			onBranchChange: () => () => {},
			getGitBranch: () => null,
			getExtensionStatuses: () => new Map(),
			getAvailableProviderCount: () => providerCount,
		});

		const output = stripAnsi(footer.render(200).join("\n"));
		assert.ok(output.includes("example-provider/test-model"), output);
		footer.dispose();
	}
});

test("footer prefers subscription quota bars over session cost", async () => {
	const originalFetch = globalThis.fetch;
	const cases = [
		{
			provider: "openai-codex",
			response: {
				rate_limit: {
					primary_window: {
						used_percent: 25,
						limit_window_seconds: 7 * 24 * 60 * 60,
						reset_after_seconds: 6 * 24 * 60 * 60,
					},
				},
			},
			configure: (ctx: any) => {
				ctx.modelRegistry.authStorage.list = () => ["openai"];
				ctx.modelRegistry.authStorage.get = () => ({
					type: "oauth",
					access: "test-token",
				});
			},
		},
		{
			provider: "opencode-go",
			response: {
				weeklyUsage: { usagePercent: 25, resetInSec: 6 * 24 * 60 * 60 },
			},
			configure: (ctx: any) => {
				ctx.modelRegistry.getApiKeyForProvider = async () => "test-key";
			},
		},
	];

	try {
		for (const scenario of cases) {
			globalThis.fetch = async () =>
				new Response(JSON.stringify(scenario.response), {
					status: 200,
				});
			const pi = loadExtension(footerExtension);
			const ctx = await createContext({
				model: { provider: scenario.provider, id: "test-model" },
			});
			ctx.sessionManager.getEntries = () => [
				{
					type: "message",
					message: {
						role: "assistant",
						usage: { cost: { total: 0.1234 } },
					},
				},
			];
			scenario.configure(ctx);

			await pi.emit("session_start", { reason: "startup" }, ctx);
			const footerFactory = ctx.footers[0] as any;
			const footer = footerFactory({ requestRender() {} }, ctx.ui.theme, {
				onBranchChange: () => () => {},
				getGitBranch: () => null,
				getExtensionStatuses: () => new Map(),
				getAvailableProviderCount: () => 1,
			});

			footer.render(320);
			await new Promise<void>((resolve) => setImmediate(resolve));
			const output = stripAnsi(footer.render(320).join("\n"));
			assert.doesNotMatch(output, /\$0\.123/);
			assert.match(output, /6d ██░░░░ 75%/);
			footer.dispose();
		}
	} finally {
		globalThis.fetch = originalFetch;
	}
});

async function claudeFooter(t: TestContext) {
	t.mock.method(Date, "now", () => Date.parse("2026-12-14T12:00:00Z"));
	t.mock.method(globalThis, "fetch", () => {
		assert.fail("Claude quota should not call a web endpoint from Pi");
	});
	const pi = loadExtension(footerExtension);
	const ctx = await createContext({
		cwd: "/",
		model: { provider: "claude-code", id: "sonnet" },
	});
	ctx.sessionManager.getEntries = () => [
		{
			type: "message",
			message: { role: "assistant", usage: { cost: { total: 0.1234 } } },
		},
	];
	await pi.emit("session_start", { reason: "startup" }, ctx);
	const footerFactory = ctx.footers[0] as any;
	let requestRender: () => void;
	const refreshed = new Promise<void>((resolve) => {
		requestRender = resolve;
	});
	const footer = footerFactory(
		{ requestRender: () => requestRender() },
		ctx.ui.theme,
		{
			onBranchChange: () => () => {},
			getGitBranch: () => null,
			getExtensionStatuses: () => new Map(),
		},
	);
	t.after(() => footer.dispose());
	return {
		ctx,
		refreshed,
		render: (width = 200) => stripAnsi(footer.render(width).join("\n")),
	};
}

test("footer ranks Claude quota windows by usage pace, excluding the five-hour window", async (t) => {
	await fakeClaude(t);
	process.env.TEST_CLAUDE_USAGE = JSON.stringify({
		subscription_type: "max",
		rate_limits_available: true,
		rate_limits: {
			five_hour: { utilization: 95, resets_at: "2026-12-14T12:45:00Z" },
			seven_day: { utilization: 80, resets_at: "2026-12-17T12:00:00Z" },
			seven_day_oauth_apps: { utilization: "99" },
			seven_day_sonnet: { utilization: 90 },
		},
	});
	const { ctx, render, refreshed } = await claudeFooter(t);
	assert.match(render(), /quota …/);
	await refreshed;
	const output = render();
	assert.match(output, /45m 5% · 3d █████░ 20% · Sonnet week 10%/);
	assert.doesNotMatch(output, /\$0\.123|apps week/);
	const compact = render(65);
	assert.match(compact, /45m 5% · 3d 20%/);
	assert.doesNotMatch(compact, /Sonnet week/);
	ctx.model = { provider: "copilot", id: "test-model" };
	assert.doesNotMatch(render(), /45m 5%|3d .*20%/);
});

test("footer does not invent Claude quota or show list-price cost when plan data is unavailable", async (t) => {
	await fakeClaude(t);
	process.env.TEST_CLAUDE_USAGE = JSON.stringify({
		subscription_type: null,
		rate_limits_available: false,
		rate_limits: null,
	});
	const { render, refreshed } = await claudeFooter(t);
	render();
	await refreshed;
	const output = render();
	assert.match(output, /quota unavailable/);
	assert.doesNotMatch(output, /\$0\.123|\b(?:5h|week) \d+%/);
});
