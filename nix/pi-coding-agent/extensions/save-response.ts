import type { AssistantMessage } from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, relative, resolve } from "node:path";

const DEFAULT_OUTPUT_PATH = "last-response.md";

type TextBlock = Extract<AssistantMessage["content"][number], { type: "text" }>;

function assistantText(entry: SessionEntry): string | undefined {
	if (entry.type !== "message" || entry.message.role !== "assistant") {
		return undefined;
	}

	const text = entry.message.content
		.filter((block): block is TextBlock => block.type === "text")
		.map((block) => block.text)
		.join("\n");

	return text.trim() ? text : undefined;
}

function lastAssistantText(entries: SessionEntry[]): string | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const text = assistantText(entries[index]);
		if (text !== undefined) return text;
	}
	return undefined;
}

function outputPath(rawPath: string, cwd: string): string {
	const path = rawPath.trim() || DEFAULT_OUTPUT_PATH;
	if (path === "~") return homedir();
	if (path.startsWith("~/")) return resolve(homedir(), path.slice(2));
	return resolve(cwd, path);
}

function displayPath(filePath: string, cwd: string): string {
	const relativePath = relative(cwd, filePath);
	return relativePath && !relativePath.startsWith("..")
		? relativePath
		: filePath;
}

function notify(
	ctx: ExtensionCommandContext,
	message: string,
	level: "info" | "warning" | "error",
): void {
	if (ctx.hasUI) ctx.ui.notify(message, level);
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand("save", {
		description: "Save the last agent response as Markdown",
		handler: async (args, ctx) => {
			const response = lastAssistantText(ctx.sessionManager.getBranch());
			if (response === undefined) {
				notify(
					ctx,
					"No assistant response found on the current branch",
					"warning",
				);
				return;
			}

			const filePath = outputPath(args, ctx.cwd);
			try {
				await mkdir(dirname(filePath), { recursive: true });
				await writeFile(
					filePath,
					response.endsWith("\n") ? response : `${response}\n`,
					"utf8",
				);
				notify(
					ctx,
					`Saved last response to ${displayPath(filePath, ctx.cwd)}`,
					"info",
				);
			} catch (error) {
				const reason =
					error instanceof Error ? error.message : String(error);
				notify(ctx, `Could not save response: ${reason}`, "error");
			}
		},
	});
}
