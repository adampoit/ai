import { spawnSync } from "node:child_process";

const LABEL_TTL_MS = 10_000;
const labelCache = new Map<
	string,
	{ label: string | undefined; time: number }
>();
const isJjRoot = new Map<string, boolean>();

export function getJjLabelSync(cwd: string): string | undefined {
	const cached = labelCache.get(cwd);
	if (cached && Date.now() - cached.time < LABEL_TTL_MS) return cached.label;

	if (!isJjRoot.has(cwd)) {
		const root = spawnSync("jj", ["root", "--ignore-working-copy"], {
			cwd,
			encoding: "utf8",
			timeout: 2000,
		});
		isJjRoot.set(cwd, root.status === 0);
	}
	if (!isJjRoot.get(cwd)) return undefined;

	const result = spawnSync(
		"jj",
		[
			"--ignore-working-copy",
			"--at-op=@",
			"--no-pager",
			"--color=never",
			"log",
			"--no-graph",
			"--limit",
			"1",
			"-r",
			"coalesce(heads(::@ & (bookmarks() | remote_bookmarks() | tags())), heads(@:: & (bookmarks() | remote_bookmarks() | tags())), trunk())",
			"-T",
			"separate(' ', bookmarks, tags)",
		],
		{ cwd, encoding: "utf8", timeout: 3000 },
	);
	let label: string | undefined;
	if (result.status === 0) {
		let line = (result.stdout ?? "").trim().split(/\s+/)[0] ?? "";
		if (line.endsWith("*")) line = line.slice(0, -1);
		label = line || "@";
	}
	labelCache.set(cwd, { label, time: Date.now() });
	return label;
}
