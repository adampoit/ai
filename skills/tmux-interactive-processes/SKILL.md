---
name: tmux-interactive-processes
description: Use tmux instead of background bash for long-running, interactive, inspectable, or user-attachable terminal processes. Use for development servers, watch-mode tests, REPLs, debuggers, interactive CLIs, log tailing, and commands that may run indefinitely or need later input/inspection.
---

# Tmux Interactive Processes

Use tmux when a command needs to keep running, accept later input, show ongoing output, or remain available for human attachment.

Prefer tmux over raw background shell patterns because the process stays visible, inspectable, attachable, and controllable.

## Avoid Background Bash

Do not use these patterns for long-running or interactive work:

```bash
command &
nohup command &
command > log.txt 2>&1 &
disown
tail -f log.txt
```

Use normal shell execution only when the command runs to completion and prints final output.

## Session Names

Use stable, descriptive names:

```bash
agent-<repo-or-project>-<purpose>
```

Examples:

```bash
agent-myapp-dev
agent-myapp-tests
agent-myapp-debug
agent-myapp-repl
```

Check existing sessions before creating a new one:

```bash
tmux list-sessions
```

Reuse a matching session when appropriate.

## Start Commands

For finite long-running work, use `start_tmux_job`. It creates an attachable tmux session and records durable status, exit code, and output:

```text
start_tmux_job({ command: "npm test", name: "myapp-tests" })
```

`start_tmux_job` returns after the controlled shell acknowledges the initial command and includes its generation. Immediately choose one waiting strategy:

- Use `wait_for_tmux_job` to remain in one tool call until that generation returns to the shell prompt, an anticipated output pattern appears, or the pane dies.
- Use `watch_tmux_job` for very long or interactive work. End the current response after registering the watch; Pi resumes the agent once when an exact condition occurs.

After a command exits, the tracked session keeps a live interactive shell for follow-up work. It is removed when its owning Pi session ends, except during `/reload`; orphaned sessions are recovered on a later startup.

Do not repeatedly call `sleep`, capture the pane, or query status. A wait timeout does not mean the command completed or needs input. Unknown prompts require user attachment or a deliberately registered output pattern.

Use the tracked job tools for persistent or interactive work that belongs to the current Pi session. Create an untracked detached session directly only when it must outlive Pi:

```bash
tmux new-session -d -s agent-myapp-dev -c "$PWD" 'npm run dev'
```

For commands with tricky quoting, start a shell first:

```bash
tmux new-session -d -s agent-myapp-repl -c "$PWD" bash
tmux send-keys -t agent-myapp-repl 'npm run repl' C-m
```

Inspect the pane after startup before claiming success.

## Tracked Job Tools

Use the tracked job ID returned by `start_tmux_job` with:

- `wait_for_tmux_job` — stream output inside one tool call until an exact condition, cancellation, or safety timeout.
- `watch_tmux_job` — persist exact conditions, update Pi's TUI without model turns, and resume Pi once on a match.
- `run_tmux_job_command` — submit a follow-up command to an `idle` shell and return its generation without waiting for completion.
- `send_tmux_job_input` — send literal input to the live pane, optionally followed by Enter. Input to an active program does not create a generation.
- `get_tmux_job_status` — inspect `starting`, `idle`, `active`, `dead`, or `removed` session state and the latest command.
- `get_tmux_job_output` — retrieve a bounded output tail.
- `cancel_tmux_job` — send Ctrl-C, optionally removing the session with `force: true`.
- `cleanup_tmux_job` — remove the session early while retaining metadata, command history, and output.

A command is complete only when the controlled shell reports that its generation returned to the prompt. An interactive child waiting for input remains truthfully `active`; never infer completion or input readiness from elapsed time or output silence.

Exact conditions use these shapes:

```text
{ type: "shell_idle", generation: 8 }
{ type: "output_matches", pattern: "Continue? [y/N]", mode: "literal", generation: 8 }
{ type: "pane_dead" }
```

New output watches ignore historical output unless `historical: true` is explicitly requested.

## Inspect Output

Capture recent output:

```bash
tmux capture-pane -pt agent-myapp-dev -S -200
```

Capture more history:

```bash
tmux capture-pane -pt agent-myapp-dev -S -1000
```

Use `capture-pane` to verify readiness, failures, prompts, and current state.

## Send Input

Send text followed by Enter:

```bash
tmux send-keys -t agent-myapp-dev 'help' C-m
```

Send control keys:

```bash
tmux send-keys -t agent-myapp-dev C-c
```

Use `send-keys` for REPLs, debuggers, prompts, and graceful shutdown.

## User Attachment

When useful, report the session name and attach command:

```bash
tmux attach -t agent-myapp-dev
```

## Stop Sessions

Prefer graceful shutdown first:

```bash
tmux send-keys -t agent-myapp-dev C-c
```

Inspect after shutdown:

```bash
tmux capture-pane -pt agent-myapp-dev -S -100
```

Remove the session only when it is no longer needed:

```bash
tmux kill-session -t agent-myapp-dev
```

## Checklist

1. Use `start_tmux_job` for finite long-running work and retain its returned generation.
2. Follow it with one generation-aware `wait_for_tmux_job` or `watch_tmux_job` call; never poll with repeated sleeps or status calls.
3. Register anticipated prompts as exact `output_matches` conditions before they can appear.
4. Use `send_tmux_job_input` for program, REPL, debugger, or prompt input.
5. Use `run_tmux_job_command` only while the controlled shell is `idle`.
6. Report the session name and attach command when user interaction may be needed.
7. Never describe silence as completion or as proof that input is required.
8. Use `cleanup_tmux_job` when a tracked session is no longer needed before Pi exits.

## Decision Rule

If a finite command will run long enough that a normal tool call is unsuitable, use `start_tmux_job` and then wait or watch it.

If a command is expected to run continuously, wait for input, display ongoing output, or require later interaction, use a tracked persistent tmux session. Use an untracked session only when it must outlive Pi.

If a command runs to completion promptly and only prints final output, use normal shell execution.
