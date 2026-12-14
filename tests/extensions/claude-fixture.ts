import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

export async function fakeClaude(t: TestContext) {
	const dir = await mkdtemp(join(tmpdir(), "pi-test-claude-"));
	const command = join(dir, "claude");
	t.after(() => rm(dir, { recursive: true, force: true }));
	await writeFile(
		command,
		`#!${process.execPath}
const assert = require("node:assert/strict");
const fs = require("node:fs");
assert.equal(process.env.ANTHROPIC_API_KEY, undefined);
assert.equal(process.env.CLAUDE_CONFIG_DIR, ${JSON.stringify(dir)});
const requests = fs.readFileSync(0, "utf8").trim().split("\\n").map(JSON.parse);
assert.deepEqual(requests.map(({type, request}) => [type, request]), [
  ["control_request", {subtype: "initialize"}],
  ["control_request", {subtype: "get_usage", skip_behaviors: true}],
]);
console.log(JSON.stringify({type: "control_response", response: {
  request_id: requests[1].request_id, subtype: "success",
  response: JSON.parse(process.env.TEST_CLAUDE_USAGE),
}}));
`,
		{ mode: 0o700 },
	);
	const originalEnv = process.env;
	process.env = {
		...originalEnv,
		PI_CLAUDE_CODE_COMMAND: command,
		PI_CLAUDE_CODE_CONFIG_DIR: dir,
		ANTHROPIC_API_KEY: "ignored-test-key",
	};
	for (const name of [
		"ANTHROPIC_AUTH_TOKEN",
		"ANTHROPIC_BASE_URL",
		"ANTHROPIC_FOUNDRY_API_KEY",
		"CLAUDE_CODE_USE_BEDROCK",
		"CLAUDE_CODE_USE_VERTEX",
		"CLAUDE_CODE_USE_FOUNDRY",
	])
		delete process.env[name];
	t.after(() => {
		process.env = originalEnv;
	});
}
