import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, default as test } from "node:test";
import taskwarriorExtension, {
	formatTaskContext,
} from "../../../nix/pi-coding-agent/extensions/taskwarrior.ts";
import {
	parseProfiles,
	profileTaskwarriorArgs,
} from "../../../nix/pi-coding-agent/extensions/taskwarrior/profiles.ts";
import {
	assertPublicSurface,
	createContext,
	loadExtension,
	runCommand,
} from "../helpers.ts";

let testConfigDirectory: string;
const previousConfigDirectory = process.env.TASKWARRIOR_TUI_CONFIG;

before(async () => {
	testConfigDirectory = await mkdtemp(join(tmpdir(), "pi-taskwarrior-test-"));
	process.env.TASKWARRIOR_TUI_CONFIG = testConfigDirectory;
});

after(async () => {
	if (previousConfigDirectory === undefined) {
		delete process.env.TASKWARRIOR_TUI_CONFIG;
	} else {
		process.env.TASKWARRIOR_TUI_CONFIG = previousConfigDirectory;
	}
	await rm(testConfigDirectory, { recursive: true, force: true });
});

const pendingTask = {
	id: 42,
	uuid: "12345678-1234-1234-1234-123456789abc",
	description: "Investigate the failing build",
	status: "pending",
	project: "engineering",
	priority: "H",
	tags: ["build", "ci"],
	due: "20260401T170000Z",
	entry: "20260320T120000Z",
	modified: "20260321T130000Z",
	urgency: 12.25,
	annotations: [
		{
			entry: "20260321T140000Z",
			description:
				"Failure started after the dependency update.\nCheck Linux first.",
		},
	],
	jira: "ENG-123",
};

test("taskwarrior extension registers its command and shortcut", () => {
	const pi = loadExtension(taskwarriorExtension);

	assertPublicSurface(pi, {
		commands: ["task"],
		shortcuts: ["ctrl+shift+t"],
	});
});

test("task command selects a pending task and inserts its notes", async () => {
	const pi = loadExtension(taskwarriorExtension, (command, args) => {
		assert.equal(command, "task");
		assert.deepEqual(args, [
			"rc.hooks=off",
			"rc.color=off",
			"+PENDING",
			"export",
		]);
		return { code: 0, stdout: JSON.stringify([pendingTask]), stderr: "" };
	});
	const ctx = await createContext();
	let rendered = "";
	ctx.ui.custom = async (factory: any, options?: unknown) => {
		assert.deepEqual(options, { overlay: false });
		let selected: string | null = null;
		const component = factory(
			{ requestRender() {} },
			{
				...ctx.ui.theme,
				bold: (text: string) => text,
			},
			{},
			(value: string | null) => {
				selected = value;
			},
		);
		rendered = component.render(100).join("\n");
		component.handleInput("\r");
		return selected as never;
	};

	await runCommand(pi, "task", "", ctx);

	assert.match(rendered, /Insert Taskwarrior Context/);
	assert.match(rendered, /Investigate the failing bu/);
	assert.match(ctx.editorText ?? "", /## Taskwarrior Task #42/);
	assert.match(
		ctx.editorText ?? "",
		/Failure started after the dependency update/,
	);
	assert.match(ctx.editorText ?? "", /Check Linux first/);
	assert.match(ctx.editorText ?? "", /\*\*Jira:\*\* ENG-123/);
	assert.deepEqual(ctx.notifications.at(-1), {
		message: "Inserted Taskwarrior task 42.",
		level: "info",
	});
});

test("task command uses a selected Taskwarrior profile", async () => {
	const profileDirectory = await mkdtemp(
		join(tmpdir(), "pi-taskwarrior-profile-test-"),
	);
	const personalTaskrc = join(profileDirectory, "personal.taskrc");
	const personalTaskdata = join(profileDirectory, "personal-data");
	await mkdir(personalTaskdata);
	await writeFile(personalTaskrc, "data.location=unused\n");
	await writeFile(
		join(profileDirectory, "profiles.toml"),
		[
			'default = "work"',
			"",
			"[profiles.work]",
			'taskrc = "personal.taskrc"',
			'taskdata = "personal-data"',
			'label = "Work"',
			"",
			"[profiles.personal]",
			'taskrc = "personal.taskrc"',
			'taskdata = "personal-data"',
			'label = "Personal"',
		].join("\n"),
	);

	const previousConfigDirectory = process.env.TASKWARRIOR_TUI_CONFIG;
	process.env.TASKWARRIOR_TUI_CONFIG = profileDirectory;
	try {
		const pi = loadExtension(taskwarriorExtension, (_command, args) => {
			assert.deepEqual(args, [
				"rc.hooks=off",
				...profileTaskwarriorArgs({
					name: "personal",
					taskrc: personalTaskrc,
					taskdata: personalTaskdata,
					label: "Personal",
				}),
				"42",
				"export",
			]);
			return {
				code: 0,
				stdout: JSON.stringify([pendingTask]),
				stderr: "",
			};
		});
		const ctx = await createContext();

		await runCommand(pi, "task", "--profile personal 42", ctx);

		assert.match(
			ctx.editorText ?? "",
			/## Taskwarrior Task #42 \[Personal\]/,
		);
		assert.deepEqual(ctx.notifications.at(-1), {
			message: "Inserted Taskwarrior task 42 from Personal.",
			level: "info",
		});
	} finally {
		if (previousConfigDirectory === undefined) {
			delete process.env.TASKWARRIOR_TUI_CONFIG;
		} else {
			process.env.TASKWARRIOR_TUI_CONFIG = previousConfigDirectory;
		}
		await rm(profileDirectory, { recursive: true, force: true });
	}
});

test("task picker can switch profiles before selecting a task", async () => {
	const profileDirectory = await mkdtemp(
		join(tmpdir(), "pi-taskwarrior-picker-test-"),
	);
	const workTaskrc = join(profileDirectory, "work.taskrc");
	const personalTaskrc = join(profileDirectory, "personal.taskrc");
	const workTaskdata = join(profileDirectory, "work-data");
	const personalTaskdata = join(profileDirectory, "personal-data");
	await mkdir(workTaskdata);
	await mkdir(personalTaskdata);
	await writeFile(workTaskrc, "data.location=unused\n");
	await writeFile(personalTaskrc, "data.location=unused\n");
	await writeFile(
		join(profileDirectory, "profiles.toml"),
		[
			'default = "work"',
			"",
			"[profiles.work]",
			'taskrc = "work.taskrc"',
			'taskdata = "work-data"',
			'label = "Work"',
			"",
			"[profiles.personal]",
			'taskrc = "personal.taskrc"',
			'taskdata = "personal-data"',
			'label = "Personal"',
		].join("\n"),
	);

	const previousConfigDirectory = process.env.TASKWARRIOR_TUI_CONFIG;
	process.env.TASKWARRIOR_TUI_CONFIG = profileDirectory;
	try {
		const execArgs: string[][] = [];
		const pi = loadExtension(taskwarriorExtension, (_command, args) => {
			execArgs.push(args);
			const personal = args.includes(`rc.taskrc=${personalTaskrc}`);
			return {
				code: 0,
				stdout: JSON.stringify([
					{
						...pendingTask,
						description: personal ? "Personal task" : "Work task",
					},
				]),
				stderr: "",
			};
		});
		const ctx = await createContext();
		let pickerCount = 0;
		ctx.ui.custom = async (factory: any) => {
			pickerCount += 1;
			let selected: string | null = null;
			const component = factory(
				{ requestRender() {} },
				{
					...ctx.ui.theme,
					bold: (text: string) => text,
				},
				{},
				(value: string | null) => {
					selected = value;
				},
			);
			const rendered = component.render(100).join("\n");
			if (pickerCount === 1) {
				assert.match(rendered, /Switch Taskwarrior profile/);
				component.handleInput("\x1b[A");
				component.handleInput("\r");
			} else if (pickerCount === 2) {
				assert.match(rendered, /Select Taskwarrior Profile/);
				component.handleInput("\x1b[A");
				component.handleInput("\r");
			} else {
				assert.match(rendered, /Personal task/);
				component.handleInput("\r");
			}
			return selected as never;
		};

		await runCommand(pi, "task", "", ctx);

		assert.equal(pickerCount, 3);
		assert.equal(execArgs.length, 2);
		assert.ok(execArgs[1]?.includes(`rc.taskrc=${personalTaskrc}`));
		assert.match(ctx.editorText ?? "", /Personal task/);
	} finally {
		if (previousConfigDirectory === undefined) {
			delete process.env.TASKWARRIOR_TUI_CONFIG;
		} else {
			process.env.TASKWARRIOR_TUI_CONFIG = previousConfigDirectory;
		}
		await rm(profileDirectory, { recursive: true, force: true });
	}
});

test("profile configuration resolves paths and validates names", () => {
	const config = parseProfiles(
		[
			'default = "work"',
			"",
			"[profiles.work]",
			'taskrc = "~/task/work.taskrc"',
			'taskdata = "../task/work"',
			'label = "Work"',
		].join("\n"),
		"/tmp/config/taskwarrior-tui/profiles.toml",
		"/home/example",
	);

	assert.equal(config.default, "work");
	assert.deepEqual(config.profiles[0], {
		name: "work",
		taskrc: "/home/example/task/work.taskrc",
		taskdata: "/tmp/config/task/work",
		label: "Work",
	});
	assert.throws(
		() =>
			parseProfiles(
				'[profiles.".work"]\ntaskrc = "work.taskrc"\ntaskdata = "work"',
			),
		/Invalid profile name/,
	);
});

test("task command accepts a task ID and appends to existing editor text", async () => {
	const pi = loadExtension(taskwarriorExtension, (_command, args) => {
		assert.deepEqual(args, ["rc.hooks=off", "42", "export"]);
		return { code: 0, stdout: JSON.stringify([pendingTask]), stderr: "" };
	});
	const ctx = await createContext();
	ctx.ui.setEditorText("Please fix this task.");

	await runCommand(pi, "task", "42", ctx);

	assert.ok(ctx.editorText?.startsWith("Please fix this task.\n\n"));
	assert.match(ctx.editorText ?? "", /\*\*UUID:\*\* 12345678/);
});

test("task command rejects filters instead of passing them to Taskwarrior", async () => {
	const pi = loadExtension(taskwarriorExtension, () => {
		throw new Error("task should not run");
	});
	const ctx = await createContext();

	await runCommand(pi, "task", "project:engineering", ctx);

	assert.equal(pi.execCalls.length, 0);
	assert.deepEqual(ctx.notifications.at(-1), {
		message: "Use a numeric task ID or full UUID",
		level: "error",
	});
});

test("task command reports malformed JSON details", async () => {
	const pi = loadExtension(taskwarriorExtension, () => ({
		code: 0,
		stdout: "{malformed",
		stderr: "",
	}));
	const ctx = await createContext();

	await runCommand(pi, "task", "", ctx);

	assert.match(
		ctx.notifications.at(-1)?.message ?? "",
		/Unable to load Taskwarrior tasks: Taskwarrior returned invalid JSON: .+/,
	);
	assert.equal(ctx.notifications.at(-1)?.level, "error");
});

test("formatTaskContext makes missing notes explicit", () => {
	const context = formatTaskContext({
		id: 7,
		uuid: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
		description: "A task without annotations",
	});

	assert.match(context, /### Notes\n\n_No notes\._/);
});
