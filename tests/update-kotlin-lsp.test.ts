import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { updateKotlinLsp } from "../scripts/update-kotlin-lsp.ts";

const releaseUrl =
	"https://api.github.com/repos/Kotlin/kotlin-lsp/releases/latest";
const downloadBase =
	"https://download.jetbrains.com/language-server/kotlin-server";
const suffixes = ["-aarch64.sit", ".sit", "-aarch64.tar.gz", ".tar.gz"];
const pinnedVersion = "271.9.0";
const nextVersion = "271.10.0";

async function fixture(t: test.TestContext) {
	const cwd = await mkdtemp(path.join(tmpdir(), "kotlin-lsp-update-test-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const pinPath = path.join(cwd, "kotlin-lsp-pin.json");
	const original = JSON.stringify({
		version: pinnedVersion,
		hashes: Object.fromEntries(
			suffixes.map((suffix) => [suffix, "old hash"]),
		),
	});
	await writeFile(pinPath, original);
	const calls: string[] = [];
	return {
		calls,
		original,
		read: () => readFile(pinPath, "utf8"),
		run(tag: string, responses: Record<string, Response> = {}) {
			return updateKotlinLsp(pinPath, async (input) => {
				const url = String(input);
				calls.push(url);
				if (url === releaseUrl) return Response.json({ tag_name: tag });
				return responses[url] ?? new Response(null, { status: 404 });
			});
		},
	};
}

function checksums() {
	return suffixes.map((suffix, index) => {
		const archive = `kotlin-server-${nextVersion}${suffix}`;
		const digest = Buffer.alloc(32, index + 1);
		return {
			suffix,
			url: `${downloadBase}/${nextVersion}/${archive}.sha256`,
			body: `${digest.toString("hex")} *${archive}\n`,
			sri: `sha256-${digest.toString("base64")}`,
		};
	});
}

test("Kotlin LSP updater pins the newer version and all four official checksums", async (t) => {
	const project = await fixture(t);
	const archives = checksums();
	const responses = Object.fromEntries(
		archives.map(({ url, body }) => [url, new Response(body)]),
	);
	assert.deepEqual(
		await project.run(`kotlin-lsp/v${nextVersion}`, responses),
		{
			changed: true,
			version: nextVersion,
		},
	);
	assert.deepEqual(project.calls, [
		releaseUrl,
		...archives.map(({ url }) => url),
	]);
	assert.deepEqual(JSON.parse(await project.read()), {
		version: nextVersion,
		hashes: Object.fromEntries(
			archives.map(({ suffix, sri }) => [suffix, sri]),
		),
	});
});

test("Kotlin LSP updater leaves an equal or newer pin alone", async (t) => {
	const project = await fixture(t);
	for (const version of [pinnedVersion, "271.8.1"]) {
		assert.deepEqual(await project.run(`kotlin-lsp/v${version}`), {
			changed: false,
			version: pinnedVersion,
		});
	}
	assert.deepEqual(project.calls, [releaseUrl, releaseUrl]);
	assert.equal(await project.read(), project.original);
});

test("Kotlin LSP updater rejects an unexpected release tag", async (t) => {
	const project = await fixture(t);
	await assert.rejects(
		project.run(`other/v${nextVersion}`),
		/Unexpected Kotlin LSP release tag/,
	);
	assert.deepEqual(project.calls, [releaseUrl]);
	assert.equal(await project.read(), project.original);
});

test("Kotlin LSP updater leaves the pin intact if a checksum is missing or invalid", async (t) => {
	const project = await fixture(t);
	const [last, ...remaining] = checksums().reverse();
	const responses = () =>
		Object.fromEntries(
			remaining.map(({ url, body }) => [url, new Response(body)]),
		);
	await assert.rejects(
		project.run(`kotlin-lsp/v${nextVersion}`, responses()),
		/HTTP 404/,
	);
	assert.equal(await project.read(), project.original);
	await assert.rejects(
		project.run(`kotlin-lsp/v${nextVersion}`, {
			...responses(),
			[last.url]: new Response(last.body.replace(".tar.gz", ".sit")),
		}),
		/Invalid SHA-256 checksum/,
	);
	assert.equal(await project.read(), project.original);
});
