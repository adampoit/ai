import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	createCuaDriverExtension,
	interopEnv,
	resolveCuaDriver,
	type ResolveDeps,
} from "../../../nix/pi-coding-agent/extensions/cua-driver.ts";

const WINDOWS_BIN =
	"/mnt/c/Users/adam/AppData/Local/Programs/Cua/cua-driver/bin/cua-driver.exe";

function deps(overrides: Partial<ResolveDeps> & { files?: string[] } = {}) {
	const files = new Set(overrides.files ?? []);
	const runs: Array<{ command: string; args: string[] }> = [];
	const resolved: ResolveDeps = {
		platform: "linux",
		env: { PATH: "/usr/bin" },
		home: "/home/adam",
		isExecutable: (path) => files.has(path),
		run: async (command, args) => {
			runs.push({ command, args });
			if (command.endsWith("cmd.exe"))
				return "C:\\Users\\adam\\AppData\\Local";
			if (command === "wslpath") return "/mnt/c/Users/adam/AppData/Local";
			return undefined;
		},
		...overrides,
	};
	return { deps: resolved, runs };
}

function registeredServers(extensionDeps: ResolveDeps) {
	const servers: Array<{ name: string; config: Record<string, unknown> }> =
		[];
	const pi = {
		registerMcpServer: (name: string, config: Record<string, unknown>) =>
			servers.push({ name, config }),
	};
	return createCuaDriverExtension(extensionDeps)(
		pi as unknown as ExtensionAPI,
	).then(() => servers);
}

test("WSL uses the Windows install from LOCALAPPDATA", async () => {
	const { deps: wsl } = deps({
		env: { PATH: "/usr/bin", WSL_DISTRO_NAME: "NixOS" },
		files: [WINDOWS_BIN],
	});

	assert.deepEqual(await resolveCuaDriver(wsl), {
		command: WINDOWS_BIN,
		desktop: "Windows",
		viaWslInterop: true,
	});
});

test("WSL prefers a cua-driver.exe already on PATH", async () => {
	const onPath = "/mnt/c/tools/cua-driver.exe";
	const { deps: wsl, runs } = deps({
		env: { PATH: "/usr/bin:/mnt/c/tools", WSL_DISTRO_NAME: "NixOS" },
		files: [onPath, WINDOWS_BIN],
	});

	assert.equal((await resolveCuaDriver(wsl))?.command, onPath);
	assert.deepEqual(runs, []);
});

test("WSL falls back to a Linux install when Windows has none", async () => {
	const { deps: wsl } = deps({
		env: { PATH: "/usr/bin", WSL_DISTRO_NAME: "NixOS" },
		files: ["/home/adam/.local/bin/cua-driver"],
	});

	assert.deepEqual(await resolveCuaDriver(wsl), {
		command: "/home/adam/.local/bin/cua-driver",
		desktop: "Linux",
		viaWslInterop: false,
	});
});

test("macOS prefers the installer link into CuaDriver.app", async () => {
	const { deps: mac } = deps({
		platform: "darwin",
		env: { PATH: "/opt/bin" },
		home: "/Users/adam",
		files: [
			"/Users/adam/.local/bin/cua-driver",
			"/opt/bin/cua-driver",
			"/Applications/CuaDriver.app/Contents/MacOS/cua-driver",
		],
	});

	assert.deepEqual(await resolveCuaDriver(mac), {
		command: "/Users/adam/.local/bin/cua-driver",
		desktop: "macOS",
		viaWslInterop: false,
	});
});

test("macOS falls back to the app bundle", async () => {
	const { deps: mac } = deps({
		platform: "darwin",
		home: "/Users/adam",
		files: ["/Applications/CuaDriver.app/Contents/MacOS/cua-driver"],
	});

	assert.equal(
		(await resolveCuaDriver(mac))?.command,
		"/Applications/CuaDriver.app/Contents/MacOS/cua-driver",
	);
});

test("no server is registered without an install", async () => {
	const { deps: none } = deps({
		env: { PATH: "/usr/bin", WSL_DISTRO_NAME: "NixOS" },
		run: async () => undefined,
	});

	assert.deepEqual(await registeredServers(none), []);
});

test("registers a deferred stdio server", async () => {
	const { deps: mac } = deps({
		platform: "darwin",
		home: "/Users/adam",
		files: ["/Users/adam/.local/bin/cua-driver"],
	});

	const [server] = await registeredServers(mac);
	assert.equal(server.name, "cua-driver");
	assert.equal(server.config.command, "/Users/adam/.local/bin/cua-driver");
	assert.deepEqual(server.config.args, ["mcp"]);
	assert.equal(server.config.exposure, "deferred");
	assert.equal(server.config.env, undefined);
	assert.match(String(server.config.description), /macOS desktop/);
});

test("forwards CUA settings to Windows through WSLENV", async () => {
	const { deps: wsl } = deps({
		env: {
			PATH: "/usr/bin",
			WSL_DISTRO_NAME: "NixOS",
			WSLENV: "TERM:COLORTERM",
			CUA_DRIVER_RS_TELEMETRY_ENABLED: "0",
			CUA_DRIVER_PERMISSION_MODE: "standard",
		},
		files: [WINDOWS_BIN],
	});

	const [server] = await registeredServers(wsl);
	assert.deepEqual(server.config.env, {
		WSLENV: "TERM:COLORTERM:CUA_DRIVER_RS_TELEMETRY_ENABLED:CUA_DRIVER_PERMISSION_MODE",
	});
});

test("WSLENV keeps existing entries and their flags", () => {
	assert.deepEqual(
		interopEnv({ WSLENV: "CUA_DRIVER_HOME/p:TERM", CUA_DRIVER_HOME: "/x" }),
		{ WSLENV: "CUA_DRIVER_HOME/p:TERM" },
	);
	assert.equal(interopEnv({ WSLENV: "TERM" }), undefined);
});
