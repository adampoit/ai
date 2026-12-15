import { readFile, writeFile } from "node:fs/promises";

const latestReleaseUrl =
	"https://api.github.com/repos/Kotlin/kotlin-lsp/releases/latest";
const downloadBase =
	"https://download.jetbrains.com/language-server/kotlin-server";
const defaultPinPath = new URL("../nix/kotlin-lsp-pin.json", import.meta.url);

type Pin = { version: string; hashes: Record<string, string> };

function isNewer(candidate: string, current: string) {
	const currentParts = current.split(".");
	for (const [i, part] of candidate.split(".").entries()) {
		const difference = Number(part) - Number(currentParts[i]);
		if (difference !== 0) return difference > 0;
	}
	return false;
}

export async function updateKotlinLsp(
	pinPath: string | URL = defaultPinPath,
	fetchImpl = fetch,
) {
	async function get(url: string, headers?: HeadersInit) {
		const response = await fetchImpl(url, {
			headers,
			signal: AbortSignal.timeout(30_000),
		});
		if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
		return response;
	}

	const pin: Pin = JSON.parse(await readFile(pinPath, "utf8"));
	const token = process.env.GH_TOKEN;
	const release = await get(
		latestReleaseUrl,
		token ? { Authorization: `Bearer ${token}` } : undefined,
	);
	const { tag_name: tag } = await release.json();
	const version = /^kotlin-lsp\/v(\d+\.\d+\.\d+)$/.exec(tag)?.[1];
	if (!version) throw new Error(`Unexpected Kotlin LSP release tag: ${tag}`);
	if (!isNewer(version, pin.version))
		return { changed: false, version: pin.version };

	const hashes = Object.fromEntries(
		await Promise.all(
			Object.keys(pin.hashes).map(async (suffix) => {
				const archive = `kotlin-server-${version}${suffix}`;
				const response = await get(
					`${downloadBase}/${version}/${archive}.sha256`,
				);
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
		`${JSON.stringify({ version, hashes }, null, "\t")}\n`,
	);
	return { changed: true, version };
}

if (import.meta.main) {
	const { changed, version } = await updateKotlinLsp();
	console.log(
		changed
			? `Updated Kotlin LSP to ${version}`
			: `No update for Kotlin LSP ${version}`,
	);
}
