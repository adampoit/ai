# Tmux Jobs Redesign

## Status

Implemented by `nix/pi-coding-agent/extensions/tmux-jobs/index.ts` and covered by `tests/extensions/tmux-jobs/tmux-jobs.test.ts`.

## Problem

The tmux-jobs extension was introduced so a model can start a long command, wait inside one tool call, and see streaming output without spending a model turn polling every few seconds.

The original implementation has two problems:

1. Completed tmux sessions remain forever.
2. Waiting only for process completion can strand the model when the foreground program requests input.

A persistent session is also useful after the initial command: the agent may want to inspect it, send input, or run another command in the same environment.

## Goals

- Keep one live shell in each tracked tmux session.
- Allow initial and follow-up commands to use that shell.
- Determine command start and completion authoritatively from the shell.
- Stream output in Pi without creating periodic model turns.
- Wake the model only for an exact registered event.
- Allow exact output patterns for anticipated prompts.
- Preserve sessions across Pi extension reloads.
- Clean sessions when their owning Pi session ends.
- Recover sessions orphaned by a crashed Pi process without retention timeouts.
- Preserve bounded durable output and final command information after cleanup.

## Non-goals

- Do not infer a fuzzy `possibly_waiting_for_input` state.
- Do not claim to detect arbitrary programs waiting on stdin.
- Do not use output silence as proof that input is required.
- Do not return control to the model periodically just to poll again.
- Do not require syscall tracing, `LD_PRELOAD`, DTrace, eBPF, or elevated privileges.
- Do not support multiple simultaneous foreground commands in one pane.

## Fundamental Constraint

A terminal does not expose the semantic fact that a foreground program needs user input. A PTY or tmux sees bytes written to and sent through the terminal, but it does not receive a notification when a child calls `read()`, `poll()`, `select()`, or `kqueue()`.

System-call interception would be incomplete and non-portable, and even perfect interception would only show that a thread is monitoring stdin. It would not prove that the entire process is idle or that user input is required.

The design must therefore use only authoritative events:

- The controlled shell accepted a command.
- The controlled shell returned to its prompt.
- The pane died.
- A caller-specified output pattern appeared.

Unknown prompts cannot wake the model automatically without heuristics. They must be handled by a user, by a pattern registered in advance, or by cancelling the wait/watch.

## State Model

The session state should be separate from the latest command result.

### Session state

```ts
type SessionState = "starting" | "idle" | "active" | "dead" | "removed";
```

- `starting`: tmux and the controlled shell are being initialized.
- `idle`: the shell is at its prompt and can accept a new command.
- `active`: the shell has accepted a foreground command and has not returned to its prompt.
- `dead`: the pane no longer has a live shell.
- `removed`: Pi deliberately cleaned up the tmux session.

An interactive child waiting for input remains `active`. This is intentional and truthful.

### Command identity

Every shell command receives a monotonically increasing generation:

```ts
type CommandState = {
	generation: number;
	startedAt: number;
	finishedAt?: number;
	exitCode?: number;
};
```

Generation numbers prevent stale prompt markers or historical output from satisfying a wait for a newer command.

A wait for command generation `8` is complete only when the shell reports that generation `8` returned to the prompt.

## Controlled Shell

Start tmux with a controlled interactive Bash shell rather than running one command and then replacing it with a shell.

Use a generated rcfile:

```text
bash --noprofile --rcfile <generated-rcfile> -i
```

The rcfile must install shell lifecycle hooks that report:

1. Shell ready at its first prompt.
2. Command accepted, with the next generation.
3. Prompt returned, with the generation and exit code.
4. Shell exit when possible.

The hooks should write structured events through a separate control channel, not by parsing the visible prompt. Suitable channels include an append-only event file, FIFO, or local Unix socket owned by the extension. Writes must be atomic or line-delimited so a monitor never observes partial JSON.

Do not implement command lifecycle by generating a unique wrapper script for every follow-up command. Commands entered with `send-keys`, by an attached user, or by a tool should all pass through the same shell hooks.

Bash pre-execution hooks are subtle. Use or implement a guarded preexec/precmd mechanism and test multiline commands, empty commands, Ctrl+C, command-not-found, shell builtins, and prompt-command recursion. The prompt-return hook must capture `$?` before running any helper that could overwrite it.

The start tool must wait internally for the shell-ready event before submitting the initial command. That readiness wait does not create a model turn.

## Output Capture

Continue piping pane output into a bounded durable log. The log is needed after the tmux session has been removed.

Requirements:

- Keep at most the configured byte limit.
- Preserve partial lines and prompts without trailing newlines.
- Sanitize terminal control sequences for model-facing text.
- Prefer `tmux capture-pane` while the pane is alive so Pi shows the rendered screen rather than raw readline control sequences.
- Fall back to the durable log after cleanup or pane death.
- Match output conditions against data produced after the watch registration, not against old output.

Store a monotonically increasing output byte offset or sequence number. A new `output_matches` condition records the current offset and searches only later output unless the caller explicitly requests historical matching.

Shell events and pane output travel separate pipes, so an idle shell may be observed before its command's output reaches the durable log. When a command finishes, the controlled shell writes a private OSC marker carrying a per-job token into the pane. The output sink strips it and records the byte offset at which it arrived. A condition registered on an idle shell starts at that command's marker offset, waiting briefly for it if necessary.

## Event-driven Waiting

Internal polling is acceptable; periodic model turns are not.

A wait tool remains one in-flight tool call. It streams partial output through `onUpdate` and resolves only when an exact condition occurs, the caller cancels it, or an explicit safety timeout expires.

Suggested condition schema:

```ts
type WaitCondition =
	| {
			type: "shell_idle";
			generation: number;
	  }
	| {
			type: "output_matches";
			pattern: string;
			mode?: "literal" | "regex";
			generation?: number;
	  }
	| {
			type: "pane_dead";
	  };
```

Suggested result reasons:

```ts
type WaitReason =
	"shell_idle" | "output_match" | "pane_dead" | "timeout" | "cancelled";
```

A timeout is a safety boundary for one wait operation. It must not be interpreted as command completion, session idleness, or an input prompt. It also must not become an instruction for the model to poll every fixed interval.

### Blocking wait

`wait_for_tmux_job` should:

- Default to the active command's `shell_idle` event when one exists.
- Stream the current terminal view in the tool block.
- Support one or more exact output conditions.
- Return immediately if the requested generation already completed.
- Never return `shell_idle` because output became quiet.

### Persistent watch

`watch_tmux_job` should register the same conditions durably and return immediately. The agent then ends its response.

While a watch is active:

- The extension monitors shell events and output internally.
- Pi displays streaming output in a widget or another extension-owned TUI component. `onUpdate` cannot be used after the watch tool has returned.
- No model turns occur merely because output changed or time elapsed.
- When an exact condition occurs, use `pi.sendMessage(..., { deliverAs: "followUp", triggerTurn: true })` to resume the model once.
- Remove the satisfied registration before triggering the turn.

Persist watch conditions, generation, and output offset so `/reload` can restore them without stale matches.

## Interaction Model

### Starting a session

`start_tmux_job` should:

1. Create durable metadata and output storage.
2. Create the tmux session and controlled shell.
3. Wait internally for shell readiness.
4. Submit the initial command.
5. Wait for the shell's command-start acknowledgement.
6. Return the job ID, session name, and command generation.

It should not wait for command completion.

### Follow-up commands

`run_tmux_job_command` should be non-blocking:

1. Require the shell to be `idle`.
2. Submit the command through the shell.
3. Wait internally only for the command-start acknowledgement.
4. Return the new generation.

The caller can then register one blocking wait or persistent watch. Reject a second command while the pane is `active`.

### Raw input

`send_tmux_job_input` sends literal input to the live pane, optionally followed by Enter.

- If the shell is `active`, the input belongs to the foreground program and does not change command generation.
- If the shell is `idle` and Enter submits a command, the shell hooks create and report a new generation.
- The tool should return any newly observed generation when submission at an idle prompt can be confirmed.
- Sending raw input never fabricates completion or input-waiting state.

Prefer `run_tmux_job_command` for shell commands and `send_tmux_job_input` for responses, REPL input, debugger commands, and control interaction.

### Anticipated prompts

A model that expects interaction can register exact output conditions in the same turn that starts the command:

```text
run_tmux_job_command({ job_id, command: "deploy" })
watch_tmux_job({
  job_id,
  until: [
    { type: "shell_idle", generation: 8 },
    { type: "output_matches", pattern: "Continue? [y/N]", mode: "literal", generation: 8 }
  ]
})
```

If the prompt appears, Pi resumes the model once. The model sends its answer and registers another wait/watch for generation 8.

## User Interaction During a Wait

The user should continue to see output while the model is blocked in `wait_for_tmux_job`.

If practical in Pi's TUI, provide an interactive terminal component or a clear attach command so the user can supply input without requiring a model turn. A custom component may forward keyboard input to the pane, but it must have an explicit interaction mode so ordinary Pi keybindings are not accidentally sent to the child process.

This is a user escape hatch, not automatic prompt detection.

## Tools

The intended public surface is:

- `start_tmux_job`: create the persistent session and submit the initial command.
- `run_tmux_job_command`: submit one follow-up command and return its generation.
- `send_tmux_job_input`: send literal terminal input.
- `wait_for_tmux_job`: block within one tool call until an exact event.
- `watch_tmux_job`: register an exact event and resume Pi when it occurs.
- `get_tmux_job_status`: report session state, active generation, and latest command result.
- `get_tmux_job_output`: return a bounded output tail.
- `cancel_tmux_job`: send Ctrl+C to the active foreground command; optionally force cleanup.
- `cleanup_tmux_job`: remove the tmux session early while retaining durable output and command history.

Tool descriptions and prompt guidelines must make these distinctions explicit. In particular, models must not use repeated status calls or short timeout loops.

## Cleanup and Ownership

Record ownership when creating a job:

```ts
type JobOwner = {
	sessionId: string;
	sessionFile: string;
	pid: number;
	processStartedAt?: number;
	runtimeToken: string;
};
```

Use `ctx.sessionManager.getSessionId()` and `getSessionFile()` for Pi-session ownership.

Handle Pi's `session_shutdown` event:

- Preserve sessions for `reason === "reload"`.
- Clean sessions owned by the old Pi session for `quit`, `new`, `resume`, and `fork`.
- Cancel active waits and watches before removing tmux sessions.
- Retain metadata, command history, and bounded output after cleanup.

### Crash recovery

`session_shutdown` cannot run after `SIGKILL`, a Pi crash, or a machine crash. On `session_start`, scan tracked jobs and remove sessions whose owning Pi process is no longer alive.

Do not rely on PID alone if a practical process-identity check is available. Record a process start identity or runtime token to reduce PID-reuse mistakes. Recovery must never kill a session demonstrably owned by another live Pi process.

Legacy jobs without ownership metadata may be cleaned only when safely identifiable as completed/dead. Do not kill an unowned running job merely because it is old.

Startup recovery cannot reach jobs recorded in a state directory that no later Pi process scans, such as a throwaway `PI_TMUX_JOB_STATE_DIR`. The output sink therefore also polls the owner PID and kills its own session by exact name on the recorded tmux socket once that process is gone, retrying until the session ends. A reused PID can only delay this cleanup.

No age-based retention timeout is required.

## Durable State

Bump the state format version and use explicit migration behavior. Suggested files:

```text
<state-root>/<job-id>/
  metadata.json
  session-state.json
  latest-command.json
  command-history.jsonl
  shell-events.jsonl
  output.log
  watches/
  session-cleaned
```

`session-state.json` is the latest materialized shell state for fast reads, while `latest-command.json` keeps the latest command result separate. `shell-events.jsonl` and `command-history.jsonl` provide recovery and debugging without overwriting prior command results.

State writes must use temporary files plus atomic rename where appropriate.

## Concurrency and Races

- Serialize command submission per job.
- Reject command submission unless the shell is authoritatively `idle`.
- Associate every completion event with a generation.
- Register watch output offsets before accepting new output to avoid missed events.
- Remove a watch durably before triggering its model turn.
- Make cleanup idempotent.
- Treat a missing tmux session during cleanup as success.
- Do not mark cleanup complete after an unexpected tmux failure.
- A cancelled wait must not cancel the tmux command unless the caller explicitly requests that behavior.
- `/reload` must stop the old monitor before the replacement monitor restores registrations.

## TUI Behavior

### Blocking wait

Use `onUpdate` to render the latest terminal output similarly to Pi's Bash tool. Updates replace the partial result and do not enter model context until the tool resolves.

### Persistent watch

Use `ctx.ui.setWidget` or an equivalent persistent component to show:

- Job ID and session name.
- Session state and active generation.
- A bounded terminal tail.
- Attach/input hints.

Update the component internally as output changes. Do not trigger model turns for rendering updates.

Clear widgets and footer status on watch completion, cleanup, and session shutdown.

## Acceptance Tests

Add unit tests and at least one real-tmux integration test covering:

1. Controlled shell emits ready, command-start, and command-finish events.
2. Initial command completion leaves the shell alive and `idle`.
3. A follow-up command submitted normally receives a new generation.
4. A command entered through raw input at an idle prompt is observed by shell hooks.
5. Input sent to an active interactive command does not create a generation.
6. `wait_for_tmux_job` streams output without intermediate model turns.
7. A shell-idle wait resolves only for the requested generation.
8. An exact output pattern matches prompts without trailing newlines.
9. Historical output does not satisfy a newly registered pattern.
10. A persistent watch triggers exactly one follow-up model turn.
11. Watch output updates the TUI without model turns.
12. `/reload` preserves sessions and restores watches.
13. `quit`, `new`, `resume`, and `fork` clean owned sessions.
14. A crashed-owner session is reclaimed on the next startup.
15. Sessions owned by another live Pi process are untouched.
16. Explicit cleanup is idempotent and retains durable output.
17. Ctrl+C completes the active generation as cancelled while leaving the shell usable.
18. Forced cancellation removes the session.
19. Concurrent command submissions are rejected.
20. Output remains bounded and readable after cleanup.

Run:

```bash
npm run typecheck
node --import tsx --test tests/extensions/tmux-jobs/tmux-jobs.test.ts
```

Also run a real tmux smoke test that creates a uniquely named session and verifies no session remains afterward.

## Suggested Implementation Order

1. Define versioned session, command-generation, event, watch, and ownership types.
2. Implement and integration-test the controlled Bash lifecycle hooks.
3. Replace wrapper-based command status with shell event consumption.
4. Make initial and follow-up command submission non-blocking.
5. Implement generation-aware blocking waits with streaming `onUpdate`.
6. Implement exact output matching with output offsets.
7. Implement durable watches and a streaming TUI widget.
8. Implement session-shutdown cleanup and crash recovery.
9. Add migration behavior for existing state and sessions.
10. Update the tmux skill and tool prompt guidance.

## Decisions Already Made

- Persistent sessions are Pi-session-owned by default.
- `/reload` preserves them.
- Other Pi session shutdown reasons clean them.
- Cleanup is lifecycle- and ownership-based, not age-based.
- No fuzzy input-waiting state will be exposed.
- No periodic model polling will be introduced.
- Unknown prompts cannot be handled automatically without user involvement or an exact caller-provided pattern.
