import type { CommandState, Job, WaitReason } from "./types.ts";

export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'"'"'`)}'`;
}

export function formatDuration(milliseconds: number): string {
	const seconds = Math.max(0, Math.round(milliseconds / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
	const hours = Math.floor(minutes / 60);
	return `${hours}h ${minutes % 60}m`;
}

export function commandOutcome(command: CommandState | undefined): string {
	if (!command) return "no command recorded";
	if (command.finishedAt === undefined)
		return `generation ${command.generation} active`;
	const exit =
		command.exitCode === undefined
			? "unknown exit"
			: `exit ${command.exitCode}`;
	return `generation ${command.generation} finished (${exit})`;
}

export function formatJob(job: Job, output = "", reason?: WaitReason): string {
	const command = job.latestCommand;
	const elapsed = command
		? (command.finishedAt ?? Date.now()) - command.startedAt
		: Date.now() - job.metadata.createdAt;
	const reasonText = reason ? `\nWait reason: ${reason}.` : "";
	const error = job.session.error ? `\n${job.session.error}` : "";
	const recentOutput = output ? `\n\nRecent output:\n${output}` : "";
	const session =
		job.session.state === "removed"
			? `Session: ${job.metadata.session} (removed)`
			: `Session: ${job.metadata.session}\nAttach: tmux attach -t ${shellQuote(job.metadata.session)}`;
	return [
		`Tmux job ${job.metadata.id}: ${job.session.state}; ${commandOutcome(command)} after ${formatDuration(elapsed)}.`,
		session,
		`${reasonText}${error}${recentOutput}`,
	]
		.filter(Boolean)
		.join("\n");
}
