import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const SERVER_NAME = "cua-driver";

const WINDOWS_CMD = "/mnt/c/WINDOWS/system32/cmd.exe";
const LOOKUP_TIMEOUT_MS = 5_000;

export type CuaDriverTarget = {
	command: string;
	desktop: "macOS" | "Windows" | "Linux";
	viaWslInterop: boolean;
};

export type ResolveDeps = {
	platform: NodeJS.Platform;
	env: NodeJS.ProcessEnv;
	home: string;
	isExecutable: (path: string) => boolean;
	run: (
		command: string,
		args: string[],
		cwd?: string,
	) => Promise<string | undefined>;
};

function isExecutable(path: string): boolean {
	try {
		accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function run(
	command: string,
	args: string[],
	cwd?: string,
): Promise<string | undefined> {
	return new Promise((resolve) => {
		execFile(
			command,
			args,
			{ cwd, timeout: LOOKUP_TIMEOUT_MS, encoding: "utf8" },
			(error, stdout) => resolve(error ? undefined : stdout.trim()),
		);
	});
}

const defaultDeps: ResolveDeps = {
	platform: process.platform,
	env: process.env,
	home: homedir(),
	isExecutable,
	run,
};

function findOnPath(
	name: string,
	{ env, isExecutable }: ResolveDeps,
): string | undefined {
	for (const dir of (env.PATH ?? "").split(":")) {
		if (!dir) continue;
		const candidate = join(dir, name);
		if (isExecutable(candidate)) return candidate;
	}
	return undefined;
}

export function isWsl({ platform, env }: ResolveDeps): boolean {
	return (
		platform === "linux" && Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP)
	);
}

// The official Windows installer puts this directory on the user PATH, which
// WSL only appends when appendWindowsPath is enabled.
async function findWindowsInstall(
	deps: ResolveDeps,
): Promise<string | undefined> {
	const onPath = findOnPath("cua-driver.exe", deps);
	if (onPath) return onPath;

	// Running cmd.exe from a Linux cwd prints a UNC-path warning.
	const localAppData = await deps.run(
		WINDOWS_CMD,
		["/d", "/c", "echo %LOCALAPPDATA%"],
		"/mnt/c",
	);
	if (!localAppData || localAppData.includes("%")) return undefined;
	const linuxPath = await deps.run("wslpath", ["-u", localAppData]);
	if (!linuxPath) return undefined;

	const candidate = join(
		linuxPath,
		"Programs/Cua/cua-driver/bin/cua-driver.exe",
	);
	return deps.isExecutable(candidate) ? candidate : undefined;
}

// Prefer the installer's link into CuaDriver.app: macOS attributes the
// Accessibility and Screen Recording grants to that bundle.
function findUnixInstall(deps: ResolveDeps): string | undefined {
	const candidates = [
		join(deps.home, ".local/bin/cua-driver"),
		findOnPath("cua-driver", deps),
		deps.platform === "darwin"
			? "/Applications/CuaDriver.app/Contents/MacOS/cua-driver"
			: undefined,
	];
	return candidates.find(
		(candidate): candidate is string =>
			candidate !== undefined && deps.isExecutable(candidate),
	);
}

export async function resolveCuaDriver(
	deps: ResolveDeps = defaultDeps,
): Promise<CuaDriverTarget | undefined> {
	if (isWsl(deps)) {
		const windowsCommand = await findWindowsInstall(deps);
		if (windowsCommand) {
			return {
				command: windowsCommand,
				desktop: "Windows",
				viaWslInterop: true,
			};
		}
	}

	const command = findUnixInstall(deps);
	if (!command) return undefined;
	return {
		command,
		desktop: deps.platform === "darwin" ? "macOS" : "Linux",
		viaWslInterop: false,
	};
}

// Windows processes started through WSL interop only see variables named in
// WSLENV, so forward the driver's configuration explicitly.
export function interopEnv(
	env: NodeJS.ProcessEnv,
): Record<string, string> | undefined {
	const forwarded = Object.keys(env).filter(
		(name) => name.startsWith("CUA_") || name === "DO_NOT_TRACK",
	);
	if (forwarded.length === 0) return undefined;

	const existing = (env.WSLENV ?? "").split(":").filter(Boolean);
	const existingNames = new Set(existing.map((entry) => entry.split("/")[0]));
	const added = forwarded.filter((name) => !existingNames.has(name));
	return { WSLENV: [...existing, ...added].join(":") };
}

export function serverConfig(
	target: CuaDriverTarget,
	env: NodeJS.ProcessEnv = process.env,
) {
	const wslEnv = target.viaWslInterop ? interopEnv(env) : undefined;
	return {
		command: target.command,
		args: ["mcp"],
		exposure: "deferred" as const,
		description: `Computer use on the ${target.desktop} desktop: list and launch apps, take screenshots, read accessibility controls, and click, type, scroll, or drag in native apps and browsers.`,
		...(wslEnv ? { env: wslEnv } : {}),
	};
}

export function createCuaDriverExtension(deps: ResolveDeps = defaultDeps) {
	return async function (pi: ExtensionAPI) {
		const target = await resolveCuaDriver(deps);
		if (!target) return;
		pi.registerMcpServer(SERVER_NAME, serverConfig(target, deps.env));
	};
}

export default createCuaDriverExtension();
