import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const downloadBase =
	"https://download.jetbrains.com/language-server/kotlin-server";
const defaultPinPath = new URL("../nix/kotlin-lsp-pin.json", import.meta.url);

type Pin = { version: string; hashes: Record<string, string> };

export async function refreshKotlinLspHashes(
	pinPath: string | URL = defaultPinPath,
	fetchImpl = fetch,
) {
	const { version, hashes: current }: Pin = JSON.parse(
		await readFile(pinPath, "utf8"),
	);
	const hashes = Object.fromEntries(
		await Promise.all(
			Object.keys(current).map(async (suffix) => {
				const archive = `kotlin-server-${version}${suffix}`;
				const url = `${downloadBase}/${version}/${archive}.sha256`;
				const response = await fetchImpl(url, {
					signal: AbortSignal.timeout(30_000),
				});
				if (!response.ok)
					throw new Error(`${url}: HTTP ${response.status}`);
				const checksum = /^([a-f0-9]{64})(?:[ \t]+\*?(.+))?$/i.exec(
					(await response.text()).trim(),
				);
				if (!checksum || (checksum[2] && checksum[2] !== archive)) {
					throw new Error(`Invalid SHA-256 checksum for ${archive}`);
				}
				const sri = `sha256-${Buffer.from(checksum[1], "hex").toString("base64")}`;
				return [suffix, sri];
			}),
		),
	);
	await writeFile(
		pinPath,
		`${JSON.stringify({ version, hashes }, null, 2)}\n`,
	);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	await refreshKotlinLspHashes();
}
