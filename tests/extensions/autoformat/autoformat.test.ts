import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, utimes, writeFile } from "node:fs/promises";
import { basename } from "node:path";
import test from "node:test";
import autoformatExtension from "../../../nix/pi-coding-agent/extensions/autoformat.ts";
import {
	assertPublicSurface,
	createContext,
	loadExtension,
	ExecHandler,
	runCommand,
} from "../helpers.ts";

function createAutoformatExec(): ExecHandler {
	return async (command, args) => {
		if (command === "git" && args.join(" ").startsWith("ls-files")) {
			return {
				code: 0,
				stdout: ["package.json", "src/main.py", "README.md"].join("\n"),
				stderr: "",
			};
		}
		if (command === "git" && args.join(" ").startsWith("status")) {
			return { code: 0, stdout: " M package.json\n", stderr: "" };
		}
		if (command === "bash" && args[1]?.includes("command -v")) {
			const requested = args.at(-1);
			return requested === "prettier" || requested === "ruff"
				? { code: 0, stdout: `/mock/bin/${requested}\n`, stderr: "" }
				: { code: 1, stdout: "", stderr: "" };
		}
		if (basename(command) === "prettier") {
			const file = args.at(-1);
			if (typeof file !== "string")
				throw new Error("missing prettier file");
			await writeFile(file, '{\n\t"a": 1,\n\t"b": 2\n}\n');
			return { code: 0, stdout: "", stderr: "" };
		}
		if (command === "diff") {
			return {
				code: 1,
				stdout: '--- a/package.json\n+++ b/package.json\n@@ -1 +1,4 @@\n-{"b":2,"a":1}\n+{\n+\t"a": 1,\n+\t"b": 2\n+}\n',
				stderr: "",
			};
		}
		if (command.startsWith("/mock/bin/")) {
			return {
				code: 0,
				stdout: `${basename(command)} 1.0.0\n`,
				stderr: "",
			};
		}
		return { code: 1, stdout: "", stderr: `${command} not mocked` };
	};
}

function createFailingAutoformatExec(): ExecHandler {
	const exec = createAutoformatExec();
	return async (command, args, options) => {
		if (basename(command) === "prettier" && args.includes("--write")) {
			return {
				code: 2,
				stdout: "prettier stdout diagnostic",
				stderr: "prettier stderr diagnostic",
			};
		}
		return exec(command, args, options);
	};
}

function turnEnd(turnIndex: number, entries: unknown[] = []) {
	return { turnIndex, entries, continue: false };
}

async function waitFor(condition: () => boolean) {
	const deadline = Date.now() + 1000;
	while (Date.now() < deadline) {
		if (condition()) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	assert.fail("condition was not met before timeout");
}

test("autoformat extension registers its public surface", () => {
	const pi = loadExtension(autoformatExtension);

	assertPublicSurface(pi, {
		commands: ["formatters"],
		handlers: [
			"session_shutdown",
			"session_start",
			"tool_result",
			"turn_end",
		],
	});
});

test("autoformat reports detected formatter availability on session start", async () => {
	const pi = loadExtension(autoformatExtension, createAutoformatExec());
	const ctx = await createContext();

	await pi.emit("session_start", { reason: "startup" }, ctx);
	await waitFor(() =>
		ctx.statuses.some(([, status]) => status?.includes("prettier")),
	);

	const finalStatus = ctx.statuses.at(-1)?.[1] ?? "";
	assert.ok(finalStatus.includes(" prettier"), finalStatus);
	assert.ok(finalStatus.includes(" ruff"), finalStatus);
});

test("autoformat stays disabled for a project with the opt-out setting", async () => {
	const pi = loadExtension(autoformatExtension, createAutoformatExec());
	const ctx = await createContext();
	await mkdir(`${ctx.cwd}/.pi`);
	await writeFile(
		`${ctx.cwd}/.pi/settings.json`,
		JSON.stringify({ autoformat: false }),
	);
	const file = `${ctx.cwd}/package.json`;
	const original = '{"b":2,"a":1}\n';
	await writeFile(file, original);

	await pi.emit("session_start", { reason: "startup" }, ctx);
	const [patch] = await pi.emit(
		"tool_result",
		{
			toolName: "edit",
			input: { path: "package.json" },
			content: [{ type: "text", text: "Edited package.json" }],
			details: { originalContent: original },
		},
		ctx,
	);
	await pi.emit("turn_end", turnEnd(0), ctx);

	assert.equal(patch, undefined);
	assert.equal(await readFile(file, "utf8"), original);
	assert.equal(ctx.statuses.at(-1)?.[1], "fmt: off");
	assert.deepEqual(pi.execCalls, []);
});

test("autoformat command renders configured formatter details", async () => {
	const pi = loadExtension(autoformatExtension, createAutoformatExec());
	const rendered: string[] = [];
	const ctx = await createContext();
	ctx.ui.custom = async (factory: any) => {
		const view = factory(
			{ requestRender() {} },
			ctx.ui.theme,
			{ matches: () => false },
			() => {},
		);
		rendered.push(...view.render(100));
		return undefined as never;
	};

	await runCommand(pi, "formatters", "", ctx);

	const output = rendered.join("\n");
	assert.ok(output.includes("formatters"), output);
	assert.ok(output.includes("prettier"), output);
	assert.ok(output.includes("detected because of package.json"), output);
});

test("autoformat formats edit results and adds a formatter diff", async () => {
	const pi = loadExtension(autoformatExtension, createAutoformatExec());
	const ctx = await createContext();
	const file = `${ctx.cwd}/package.json`;
	await writeFile(file, '{"b":2,"a":1}\n');

	const [patch] = await pi.emit(
		"tool_result",
		{
			toolName: "edit",
			input: { path: "package.json" },
			content: [{ type: "text", text: "Edited package.json" }],
			details: { originalContent: '{"b":2,"a":1}\n' },
		},
		ctx,
	);

	assert.equal(await readFile(file, "utf8"), '{\n\t"a": 1,\n\t"b": 2\n}\n');
	assert.ok(JSON.stringify(patch).includes("autoformatted with prettier"));
	assert.equal((patch as any).details.formatter, "prettier");
	assert.ok((patch as any).details.diff.includes("--- a/package.json"));
});

test("autoformat ignores flake.lock tool results", async () => {
	const pi = loadExtension(autoformatExtension, createAutoformatExec());
	const ctx = await createContext();
	const file = `${ctx.cwd}/flake.lock`;
	const original = '{\n  "version": 7\n}\n';
	await writeFile(file, original);

	const [patch] = await pi.emit(
		"tool_result",
		{
			toolName: "write",
			input: { path: "flake.lock" },
			content: "Wrote flake.lock",
		},
		ctx,
	);

	assert.equal(patch, undefined);
	assert.equal(await readFile(file, "utf8"), original);
	assert.deepEqual(pi.execCalls, []);
	assert.deepEqual(ctx.notifications, []);
});

test("autoformat ignores modified flake.lock files at turn end", async () => {
	const pi = loadExtension(autoformatExtension, async (command, args) => {
		if (command === "git" && args.join(" ") === "status --porcelain") {
			return { code: 0, stdout: " M flake.lock\n", stderr: "" };
		}
		return { code: 1, stdout: "", stderr: `${command} not mocked` };
	});
	const ctx = await createContext();
	const file = `${ctx.cwd}/flake.lock`;
	const original = '{\n  "version": 7\n}\n';
	await writeFile(file, original);

	await pi.emit("turn_end", turnEnd(0), ctx);

	assert.equal(await readFile(file, "utf8"), original);
	assert.deepEqual(ctx.notifications, []);
	assert.deepEqual(
		pi.execCalls.map(({ command }) => command),
		["git"],
	);
});

test("autoformat falls back to Alejandra when a flake has no formatter", async () => {
	let formatterRuns = 0;
	const pi = loadExtension(autoformatExtension, async (command, args) => {
		if (command === "git" && args[0] === "ls-files") {
			return { code: 0, stdout: "source.nix\n", stderr: "" };
		}
		if (command === "bash" && args[1]?.includes("command -v")) {
			return args.at(-1) === "alejandra"
				? { code: 0, stdout: "/mock/bin/alejandra\n", stderr: "" }
				: { code: 1, stdout: "", stderr: "" };
		}
		if (command === "alejandra") {
			const file = args.at(-1);
			if (!file) throw new Error("missing Alejandra file");
			formatterRuns++;
			await writeFile(file, "formatted = true;\n");
			return { code: 0, stdout: "", stderr: "" };
		}
		return { code: 1, stdout: "", stderr: `${command} not mocked` };
	});
	const ctx = await createContext();
	await writeFile(`${ctx.cwd}/flake.nix`, "{ outputs = {}; }\n");
	const file = `${ctx.cwd}/source.nix`;
	await writeFile(file, "formatted =   true;\n");

	const [patch] = await pi.emit(
		"tool_result",
		{
			toolName: "write",
			input: { path: "source.nix" },
			content: "Wrote source.nix",
		},
		ctx,
	);

	assert.equal(formatterRuns, 1);
	assert.equal(await readFile(file, "utf8"), "formatted = true;\n");
	assert.equal(
		pi.execCalls.some(({ command }) => command === "nix"),
		false,
	);
	assert.ok(JSON.stringify(patch).includes("autoformatted with alejandra"));
});

test("autoformat reports formatter diagnostics for tool results", async () => {
	const pi = loadExtension(
		autoformatExtension,
		createFailingAutoformatExec(),
	);
	const ctx = await createContext();
	const file = `${ctx.cwd}/package.json`;
	await writeFile(file, '{"b":2,"a":1}\n');

	const [patch] = await pi.emit(
		"tool_result",
		{
			toolName: "edit",
			input: { path: "package.json" },
			content: [{ type: "text", text: "Edited package.json" }],
			details: { originalContent: '{"b":2,"a":1}\n' },
		},
		ctx,
	);

	const diagnostic = ctx.notifications.at(-1)?.message ?? "";
	assert.equal(ctx.notifications.at(-1)?.level, "warning");
	assert.ok(
		diagnostic.includes("Formatter failed for package.json"),
		diagnostic,
	);
	assert.ok(diagnostic.includes("Command: prettier --write"), diagnostic);
	assert.ok(diagnostic.includes("Exit code: 2"), diagnostic);
	assert.ok(diagnostic.includes("prettier stderr diagnostic"), diagnostic);
	assert.ok(diagnostic.includes("prettier stdout diagnostic"), diagnostic);
	assert.ok((patch as any).content[1].text.includes("autoformat failed"));
	assert.equal((patch as any).details.formatter, "prettier");
	assert.equal((patch as any).details.formatterError.exitCode, 2);
});

function prettierWriteCount(pi: {
	execCalls: { command: string; args: string[] }[];
}) {
	return pi.execCalls.filter(
		({ command, args }) =>
			basename(command) === "prettier" && args.includes("--write"),
	).length;
}

test("autoformat persists sweep failure diagnostics as a hidden session entry", async () => {
	const pi = loadExtension(
		autoformatExtension,
		createFailingAutoformatExec(),
	);
	const ctx = await createContext();
	const file = `${ctx.cwd}/package.json`;
	await writeFile(file, '{"b":2,"a":1}\n');

	const [result] = await pi.emit("turn_end", turnEnd(0), ctx);

	const diagnostic = ctx.notifications.at(-1)?.message ?? "";
	assert.equal(ctx.notifications.at(-1)?.level, "warning");
	assert.ok(diagnostic.includes("Autoformat failed for 1 file"), diagnostic);
	assert.ok(diagnostic.includes("package.json"), diagnostic);
	assert.ok(diagnostic.includes("prettier stderr diagnostic"), diagnostic);

	const [entry] = (result as any).entries;
	assert.equal(entry.type, "custom_message");
	assert.equal(entry.customType, "autoformat");
	assert.equal(entry.display, false);
	assert.ok(entry.content.includes("Exit code: 2"));
	assert.ok(entry.content.includes("prettier stdout diagnostic"));
	assert.ok(entry.content.includes("Re-read them before exact edits"));
	assert.deepEqual(pi.sentMessages, []);
});

test("autoformat formats modified files at turn end", async () => {
	const pi = loadExtension(autoformatExtension, createAutoformatExec());
	const ctx = await createContext();
	const file = `${ctx.cwd}/package.json`;
	await writeFile(file, '{"b":2,"a":1}\n');

	await pi.emit("turn_end", turnEnd(0), ctx);

	assert.equal(await readFile(file, "utf8"), '{\n\t"a": 1,\n\t"b": 2\n}\n');
	assert.deepEqual(ctx.notifications.at(-1), {
		message: "Autoformatted 1 file: package.json (prettier)",
		level: "info",
	});
});

test("autoformat appends sweep results to entries proposed by earlier handlers", async () => {
	const pi = loadExtension(autoformatExtension, createAutoformatExec());
	const ctx = await createContext();
	const file = `${ctx.cwd}/package.json`;
	await writeFile(file, '{"b":2,"a":1}\n');
	const earlierEntry = {
		type: "custom",
		customType: "other-extension",
		data: {},
	};

	const [result] = await pi.emit("turn_end", turnEnd(0, [earlierEntry]), ctx);

	const entries = (result as any).entries;
	assert.equal(entries.length, 2);
	assert.equal(entries[0], earlierEntry);
	assert.equal(entries[1].type, "custom_message");
	assert.equal(entries[1].customType, "autoformat");
	assert.equal(entries[1].display, false);
	assert.ok(entries[1].content.includes("package.json (prettier)"));
	assert.ok(entries[1].content.includes("Re-read them before exact edits"));
	assert.equal((result as any).continue, undefined);
});

test("autoformat leaves model context untouched after reporting sweep results", async () => {
	const pi = loadExtension(autoformatExtension, createAutoformatExec());
	const ctx = await createContext();
	const file = `${ctx.cwd}/package.json`;
	await writeFile(file, '{"b":2,"a":1}\n');

	const [first] = await pi.emit("turn_end", turnEnd(0), ctx);
	const [second] = await pi.emit("turn_end", turnEnd(1), ctx);

	assert.equal((first as any).entries.length, 1);
	assert.equal(second, undefined);
	assert.equal(prettierWriteCount(pi), 1);
});

test("autoformat reports a sweep failure once per file version", async () => {
	const pi = loadExtension(
		autoformatExtension,
		createFailingAutoformatExec(),
	);
	const ctx = await createContext();
	const file = `${ctx.cwd}/package.json`;
	await writeFile(file, '{"b":2,"a":1}\n');

	const [first] = await pi.emit("turn_end", turnEnd(0), ctx);
	const [second] = await pi.emit("turn_end", turnEnd(1), ctx);
	const later = new Date(Date.now() + 60_000);
	await utimes(file, later, later);
	const [afterChange] = await pi.emit("turn_end", turnEnd(2), ctx);

	assert.equal((first as any).entries.length, 1);
	assert.equal(second, undefined);
	assert.equal((afterChange as any).entries.length, 1);
	assert.equal(prettierWriteCount(pi), 2);
	assert.equal(
		ctx.notifications.filter(({ level }) => level === "warning").length,
		2,
	);
});

test("autoformat does not repeat a tool result formatter failure at turn end", async () => {
	const pi = loadExtension(
		autoformatExtension,
		createFailingAutoformatExec(),
	);
	const ctx = await createContext();
	const file = `${ctx.cwd}/package.json`;
	await writeFile(file, '{"b":2,"a":1}\n');

	await pi.emit(
		"tool_result",
		{
			toolName: "write",
			input: { path: "package.json" },
			content: "Wrote package.json",
		},
		ctx,
	);
	const [result] = await pi.emit("turn_end", turnEnd(0), ctx);

	assert.equal(result, undefined);
	assert.equal(prettierWriteCount(pi), 1);
});

test("autoformat clears its status during session shutdown", async () => {
	const pi = loadExtension(autoformatExtension);
	const ctx = await createContext();

	await pi.emit("session_shutdown", { reason: "quit" }, ctx);

	assert.deepEqual(ctx.statuses, [["autoformat", ""]]);
});

test("autoformat finds and runs formatters through the configured shell", async () => {
	const ctx = await createContext();
	const bin = `${ctx.cwd}/bin`;
	await mkdir(bin);
	const shell = `${ctx.cwd}/project-shell`;
	await writeFile(
		shell,
		`#!/bin/sh\nPATH=${bin}:$PATH FROM_PROJECT=yes exec /bin/sh "$@"\n`,
	);
	await writeFile(
		`${bin}/stylua`,
		'#!/bin/sh\necho "formatted $FROM_PROJECT" > "$1"\n',
	);
	await chmod(shell, 0o755);
	await chmod(`${bin}/stylua`, 0o755);
	const pi = loadExtension(
		autoformatExtension,
		(command, args, options) =>
			new Promise((resolve) => {
				const { cwd } = options as { cwd?: string };
				execFile(command, args, { cwd }, (error, stdout, stderr) =>
					resolve({ code: error ? 1 : 0, stdout, stderr }),
				);
			}),
	);
	pi.settings = { shellPath: shell };
	const file = `${ctx.cwd}/main.lua`;
	await writeFile(file, "x=1\n");

	await pi.emit(
		"tool_result",
		{
			toolName: "write",
			input: { path: "main.lua" },
			content: [{ type: "text", text: "Wrote main.lua" }],
		},
		ctx,
	);

	assert.equal(await readFile(file, "utf8"), "formatted yes\n");
});

test("autoformat uses Pi's own environment when the shell fails", async () => {
	const ctx = await createContext();
	const bin = `${ctx.cwd}/bin`;
	await mkdir(bin);
	await writeFile(`${bin}/stylua`, "");
	await chmod(`${bin}/stylua`, 0o755);
	const file = `${ctx.cwd}/main.lua`;
	await writeFile(file, "x=1\n");
	const pi = loadExtension(autoformatExtension, async (command) => {
		if (command !== "stylua") return { code: 1, stdout: "", stderr: "" };
		await writeFile(file, "x = 1\n");
		return { code: 0, stdout: "", stderr: "" };
	});
	pi.settings = { shellPath: "/broken/shell" };
	const oldPath = process.env.PATH;
	process.env.PATH = bin;
	try {
		await pi.emit(
			"tool_result",
			{ toolName: "write", input: { path: "main.lua" }, content: [] },
			ctx,
		);
	} finally {
		process.env.PATH = oldPath;
	}

	assert.equal(await readFile(file, "utf8"), "x = 1\n");
});
