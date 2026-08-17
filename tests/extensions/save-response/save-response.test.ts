import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import saveResponseExtension from "../../../nix/pi-coding-agent/extensions/save-response.ts";
import {
	assertPublicSurface,
	createContext,
	loadExtension,
	runCommand,
} from "../helpers.ts";

test("save-response extension registers its command", () => {
	const pi = loadExtension(saveResponseExtension);

	assertPublicSurface(pi, {
		commands: ["save"],
	});
});

test("save-response writes the latest assistant text to the default path", async () => {
	const pi = loadExtension(saveResponseExtension);
	const ctx = await createContext();
	ctx.sessionManager.getBranch = () =>
		[
			{
				type: "message",
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "private reasoning" },
						{ type: "text", text: "# Saved response\n\nDone." },
					],
				},
			},
		] as never;

	await runCommand(pi, "save", "", ctx);

	assert.equal(
		await readFile(join(ctx.cwd, "last-response.md"), "utf8"),
		"# Saved response\n\nDone.\n",
	);
	assert.deepEqual(ctx.notifications.at(-1), {
		message: "Saved last response to last-response.md",
		level: "info",
	});
});

test("save-response accepts a relative output path", async () => {
	const pi = loadExtension(saveResponseExtension);
	const ctx = await createContext();
	ctx.sessionManager.getBranch = () =>
		[
			{
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "Response" }],
				},
			},
		] as never;

	await runCommand(pi, "save", "notes/response.md", ctx);

	assert.equal(
		await readFile(join(ctx.cwd, "notes/response.md"), "utf8"),
		"Response\n",
	);
});
