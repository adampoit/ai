import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { refreshKotlinLspHashes } from "../scripts/refresh-kotlin-lsp-hashes.ts";

const downloadBase =
	"https://download.jetbrains.com/language-server/kotlin-server";
const suffixes = ["-aarch64.sit", ".sit", "-aarch64.tar.gz", ".tar.gz"];
const version = "271.10.0";

async function fixture(t: test.TestContext) {
	const cwd = await mkdtemp(path.join(tmpdir(), "kotlin-lsp-hashes-test-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const pinPath = path.join(cwd, "kotlin-lsp-pin.json");
	const original = JSON.stringify({
		version,
		hashes: Object.fromEntries(
			suffixes.map((suffix) => [suffix, "old hash"]),
		),
	});
	await writeFile(pinPath, original);
	return {
		original,
		read: () => readFile(pinPath, "utf8"),
		run: (responses: Record<string, Response>) =>
			refreshKotlinLspHashes(
				pinPath,
				async (input) =>
					responses[String(input)] ??
					new Response(null, { status: 404 }),
			),
	};
}

function checksums() {
	return suffixes.map((suffix, index) => {
		const archive = `kotlin-server-${version}${suffix}`;
		const digest = Buffer.alloc(32, index + 1);
		return {
			suffix,
			url: `${downloadBase}/${version}/${archive}.sha256`,
			body: `${digest.toString("hex")} *${archive}\n`,
			sri: `sha256-${digest.toString("base64")}`,
		};
	});
}

test("Kotlin LSP refresh keeps the version and pins all four official checksums", async (t) => {
	const project = await fixture(t);
	const archives = checksums();
	await project.run(
		Object.fromEntries(
			archives.map(({ url, body }) => [url, new Response(body)]),
		),
	);
	assert.deepEqual(JSON.parse(await project.read()), {
		version,
		hashes: Object.fromEntries(
			archives.map(({ suffix, sri }) => [suffix, sri]),
		),
	});
});

test("Kotlin LSP refresh leaves the pin intact if a checksum is missing or invalid", async (t) => {
	const project = await fixture(t);
	const [last, ...remaining] = checksums().reverse();
	const responses = () =>
		Object.fromEntries(
			remaining.map(({ url, body }) => [url, new Response(body)]),
		);
	await assert.rejects(project.run(responses()), /HTTP 404/);
	assert.equal(await project.read(), project.original);
	await assert.rejects(
		project.run({
			...responses(),
			[last.url]: new Response(last.body.replace(".tar.gz", ".sit")),
		}),
		/Invalid SHA-256 checksum/,
	);
	assert.equal(await project.read(), project.original);
});
