import { access, readFile, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

const PROFILE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PROFILE_COLORS = new Set([
	"black",
	"red",
	"green",
	"yellow",
	"blue",
	"magenta",
	"cyan",
	"gray",
	"dark-gray",
	"light-red",
	"light-green",
	"light-yellow",
	"light-blue",
	"light-magenta",
	"light-cyan",
	"white",
]);

export type TaskwarriorProfile = {
	name: string;
	taskrc: string;
	taskdata: string;
	label: string;
	color?: string;
};

export type TaskwarriorProfilesConfig = {
	default?: string;
	profiles: TaskwarriorProfile[];
};

type RawProfile = {
	taskrc?: string;
	taskdata?: string;
	label?: string;
	color?: string;
};

type RawProfilesConfig = {
	default?: string;
	profiles: Map<string, RawProfile>;
};

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function environmentHome(environment: NodeJS.ProcessEnv): string {
	return (
		environment.HOME?.trim() || environment.USERPROFILE?.trim() || homedir()
	);
}

function profilePathFromEnvironment(
	value: string,
	homeDirectory = homedir(),
): string {
	if (value === "~") return homeDirectory;
	if (value.startsWith("~/") || value.startsWith("~\\")) {
		return join(homeDirectory, value.slice(2));
	}
	if (value.startsWith("~")) {
		throw new Error("Only '~' and '~/' home-relative paths are supported");
	}
	return isAbsolute(value) ? value : resolve(process.cwd(), value);
}

export function profileConfigPath(
	environment: NodeJS.ProcessEnv = process.env,
): string {
	const homeDirectory = environmentHome(environment);
	const configuredDirectory = environment.TASKWARRIOR_TUI_CONFIG?.trim();
	if (configuredDirectory) {
		return join(
			profilePathFromEnvironment(configuredDirectory, homeDirectory),
			"profiles.toml",
		);
	}

	const configHome = environment.XDG_CONFIG_HOME?.trim()
		? profilePathFromEnvironment(environment.XDG_CONFIG_HOME, homeDirectory)
		: join(homeDirectory, ".config");
	return join(configHome, "taskwarrior-tui", "profiles.toml");
}

function stripTomlComment(line: string): string {
	let quote: '"' | "'" | undefined;
	let escaped = false;
	for (let index = 0; index < line.length; index += 1) {
		const character = line[index];
		if (quote === '"' && escaped) {
			escaped = false;
			continue;
		}
		if (quote === '"' && character === "\\") {
			escaped = true;
			continue;
		}
		if (character === '"' || character === "'") {
			if (!quote) quote = character;
			else if (quote === character) quote = undefined;
			continue;
		}
		if (character === "#" && !quote) return line.slice(0, index);
	}
	return line;
}

function findUnquotedCharacter(value: string, target: string): number {
	let quote: '"' | "'" | undefined;
	let escaped = false;
	for (let index = 0; index < value.length; index += 1) {
		const character = value[index];
		if (quote === '"' && escaped) {
			escaped = false;
			continue;
		}
		if (quote === '"' && character === "\\") {
			escaped = true;
			continue;
		}
		if (character === '"' || character === "'") {
			if (!quote) quote = character;
			else if (quote === character) quote = undefined;
			continue;
		}
		if (character === target && !quote) return index;
	}
	return -1;
}

function parseTomlString(value: string, location: string): string {
	const trimmed = value.trim();
	if (trimmed.length < 2) {
		throw new Error(`${location} must be a string`);
	}

	if (trimmed.startsWith('"')) {
		if (!trimmed.endsWith('"')) {
			throw new Error(`${location} must be a string`);
		}
		try {
			const parsed: unknown = JSON.parse(trimmed);
			if (typeof parsed !== "string") throw new Error("not a string");
			return parsed;
		} catch {
			throw new Error(`${location} contains an invalid string`);
		}
	}

	if (trimmed.startsWith("'")) {
		if (!trimmed.endsWith("'")) {
			throw new Error(`${location} must be a string`);
		}
		return trimmed.slice(1, -1);
	}

	throw new Error(`${location} must be a string`);
}

function parseKeySegment(segment: string, location: string): string {
	const trimmed = segment.trim();
	if (!trimmed) throw new Error(`${location} contains an empty key`);
	if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
		return parseTomlString(trimmed, location);
	}
	if (!/^[A-Za-z0-9_-]+$/.test(trimmed)) {
		throw new Error(`${location} contains an invalid key`);
	}
	return trimmed;
}

function parseKeyPath(value: string, location: string): string[] {
	const parts: string[] = [];
	let start = 0;
	let quote: '"' | "'" | undefined;
	let escaped = false;
	for (let index = 0; index < value.length; index += 1) {
		const character = value[index];
		if (quote === '"' && escaped) {
			escaped = false;
			continue;
		}
		if (quote === '"' && character === "\\") {
			escaped = true;
			continue;
		}
		if (character === '"' || character === "'") {
			if (!quote) quote = character;
			else if (quote === character) quote = undefined;
			continue;
		}
		if (character === "." && !quote) {
			parts.push(parseKeySegment(value.slice(start, index), location));
			start = index + 1;
		}
	}
	if (quote) throw new Error(`${location} contains an unterminated key`);
	parts.push(parseKeySegment(value.slice(start), location));
	return parts;
}

function parseProfilesToml(contents: string): RawProfilesConfig {
	const raw: RawProfilesConfig = {
		profiles: new Map(),
	};
	let currentProfile: string | undefined;
	const seenTopLevelKeys = new Set<string>();
	const seenProfileKeys = new Map<string, Set<string>>();

	for (const [lineNumber, sourceLine] of contents.split(/\r?\n/).entries()) {
		const location = `profiles.toml line ${lineNumber + 1}`;
		const line = stripTomlComment(sourceLine).trim();
		if (!line) continue;

		if (line.startsWith("[")) {
			if (!line.endsWith("]") || line.startsWith("[[")) {
				throw new Error(`${location} has an invalid table header`);
			}
			const keys = parseKeyPath(line.slice(1, -1), location);
			if (keys.length !== 2 || keys[0] !== "profiles") {
				throw new Error(
					`${location} must define a [profiles.<name>] table`,
				);
			}
			const name = keys[1];
			if (raw.profiles.has(name)) {
				throw new Error(
					`${location} defines profile '${name}' more than once`,
				);
			}
			raw.profiles.set(name, {});
			seenProfileKeys.set(name, new Set());
			currentProfile = name;
			continue;
		}

		const equals = findUnquotedCharacter(line, "=");
		if (equals < 0)
			throw new Error(`${location} must contain a key/value pair`);
		const keyPath = parseKeyPath(line.slice(0, equals), location);
		if (keyPath.length !== 1) {
			throw new Error(`${location} contains an unsupported nested key`);
		}
		const key = keyPath[0];
		const value = parseTomlString(
			line.slice(equals + 1),
			`${location} '${key}'`,
		);

		if (!currentProfile) {
			if (key !== "default") {
				throw new Error(
					`${location} contains an unknown top-level field '${key}'`,
				);
			}
			if (seenTopLevelKeys.has(key)) {
				throw new Error(`${location} defines '${key}' more than once`);
			}
			seenTopLevelKeys.add(key);
			raw.default = value;
			continue;
		}

		const profile = raw.profiles.get(currentProfile);
		const seenKeys = seenProfileKeys.get(currentProfile);
		if (!profile || !seenKeys)
			throw new Error(`${location} has no active profile`);
		if (seenKeys.has(key)) {
			throw new Error(
				`${location} defines '${key}' in profile '${currentProfile}' more than once`,
			);
		}
		seenKeys.add(key);
		if (
			key !== "taskrc" &&
			key !== "taskdata" &&
			key !== "label" &&
			key !== "color"
		) {
			throw new Error(
				`${location} contains unknown field '${key}' in profile '${currentProfile}'`,
			);
		}
		profile[key] = value;
	}

	return raw;
}

function resolveProfilePath(
	value: string,
	configPath: string,
	homeDirectory: string,
	field: string,
): string {
	if (!value) throw new Error(`${field} must not be empty`);
	let expanded = value;
	if (value === "~") expanded = homeDirectory;
	else if (value.startsWith("~/") || value.startsWith("~\\")) {
		expanded = join(homeDirectory, value.slice(2));
	} else if (value.startsWith("~")) {
		throw new Error("Only '~' and '~/' home-relative paths are supported");
	}
	return isAbsolute(expanded)
		? resolve(expanded)
		: resolve(dirname(resolve(configPath)), expanded);
}

function validateProfileName(name: string): void {
	if (!PROFILE_NAME_PATTERN.test(name)) {
		throw new Error(
			`Invalid profile name '${name}'; start with a letter or number and use only letters, numbers, '.', '-', and '_'`,
		);
	}
}

export function parseProfiles(
	contents: string,
	configPath = "profiles.toml",
	homeDirectory = homedir(),
): TaskwarriorProfilesConfig {
	const raw = parseProfilesToml(contents);
	if (raw.profiles.size === 0) {
		throw new Error(
			"Profile configuration must define at least one profile",
		);
	}
	if (raw.default !== undefined && !raw.profiles.has(raw.default)) {
		throw new Error(
			`Default profile '${raw.default}' is not defined in 'profiles'`,
		);
	}

	const profiles = [...raw.profiles.entries()]
		.sort(([left], [right]) => left.localeCompare(right))
		.map(([name, profile]) => {
			validateProfileName(name);
			if (!profile.taskrc) {
				throw new Error(
					`Profile '${name}' is missing required field 'taskrc'`,
				);
			}
			if (!profile.taskdata) {
				throw new Error(
					`Profile '${name}' is missing required field 'taskdata'`,
				);
			}
			if (profile.label !== undefined) {
				if (!profile.label.trim()) {
					throw new Error(
						`Profile '${name}' has an empty 'label' field`,
					);
				}
				if (
					[...profile.label].some((character) =>
						/[\u0000-\u001f\u007f]/.test(character),
					)
				) {
					throw new Error(
						`Profile '${name}' has control characters in its 'label' field`,
					);
				}
			}
			if (
				profile.color !== undefined &&
				!PROFILE_COLORS.has(profile.color)
			) {
				throw new Error(
					`Profile '${name}' has an unknown 'color' '${profile.color}'`,
				);
			}
			return {
				name,
				taskrc: resolveProfilePath(
					profile.taskrc,
					configPath,
					homeDirectory,
					`Profile '${name}' taskrc`,
				),
				taskdata: resolveProfilePath(
					profile.taskdata,
					configPath,
					homeDirectory,
					`Profile '${name}' taskdata`,
				),
				label: profile.label ?? name,
				...(profile.color ? { color: profile.color } : {}),
			};
		});

	return {
		...(raw.default !== undefined ? { default: raw.default } : {}),
		profiles,
	};
}

async function validateProfilePaths(
	config: TaskwarriorProfilesConfig,
): Promise<void> {
	for (const profile of config.profiles) {
		try {
			const taskrc = await stat(profile.taskrc);
			if (!taskrc.isFile()) throw new Error("is not a file");
			await access(profile.taskrc, constants.R_OK);
		} catch (error) {
			throw new Error(
				`Profile '${profile.name}' has an unreadable taskrc file at ${profile.taskrc}: ${errorMessage(error)}`,
			);
		}

		try {
			const taskdata = await stat(profile.taskdata);
			if (!taskdata.isDirectory()) {
				throw new Error("is not a directory");
			}
		} catch (error) {
			if (
				error &&
				typeof error === "object" &&
				"code" in error &&
				error.code === "ENOENT"
			) {
				continue;
			}
			throw new Error(
				`Profile '${profile.name}' has an invalid taskdata directory at ${profile.taskdata}: ${errorMessage(error)}`,
			);
		}
	}
}

export async function loadTaskwarriorProfiles(
	options: {
		configPath?: string;
		signal?: AbortSignal;
	} = {},
): Promise<TaskwarriorProfilesConfig | undefined> {
	const configPath = options.configPath ?? profileConfigPath();
	let contents: string;
	try {
		contents = await readFile(configPath, {
			encoding: "utf8",
			signal: options.signal,
		});
	} catch (error) {
		if (
			error &&
			typeof error === "object" &&
			"code" in error &&
			error.code === "ENOENT"
		) {
			return undefined;
		}
		throw new Error(
			`Unable to read Taskwarrior profiles at ${configPath}: ${errorMessage(error)}`,
		);
	}

	try {
		const config = parseProfiles(
			contents,
			configPath,
			environmentHome(process.env),
		);
		await validateProfilePaths(config);
		return config;
	} catch (error) {
		throw new Error(
			`Invalid Taskwarrior profiles at ${configPath}: ${errorMessage(error)}`,
		);
	}
}

export function profileTaskwarriorArgs(profile: TaskwarriorProfile): string[] {
	return [
		`rc.taskrc=${profile.taskrc}`,
		`rc.data.location=${profile.taskdata}`,
	];
}

export function findTaskwarriorProfile(
	config: TaskwarriorProfilesConfig,
	name: string,
): TaskwarriorProfile | undefined {
	return config.profiles.find((profile) => profile.name === name);
}
