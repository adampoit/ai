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

After starting a tracked job, immediately choose one waiting strategy:

- Use `wait_for_tmux_job` to block until the job reaches a terminal state.
- Use `watch_tmux_job` for very long work. End the current response after registering the watch; Pi will automatically resume the agent when the job finishes.

Do not repeatedly call `sleep`, capture the pane, and decide whether to keep waiting. A wait timeout does not mean the job completed; wait again or register a watch.

For persistent or interactive processes that are not expected to exit, create a detached session directly:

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

- `wait_for_tmux_job` — wait within one tool call, with progress updates and cancellation support.
- `watch_tmux_job` — persist a completion watch and automatically resume Pi.
- `get_tmux_job_status` — inspect current state and recent output without waiting.
- `get_tmux_job_output` — retrieve a bounded output tail.
- `cancel_tmux_job` — send Ctrl-C, optionally killing the session with `force: true`.

A job is complete only when its tracked state is `succeeded`, `failed`, `cancelled`, or `lost`. Never infer completion from elapsed time.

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

1. Use `start_tmux_job` for finite long-running work.
2. Follow it with one `wait_for_tmux_job` or `watch_tmux_job` call; never poll with repeated sleeps.
3. For persistent interactive work, run `tmux list-sessions` and reuse or create a descriptive session.
4. Inspect pane output after startup.
5. Report the session name to the user.
6. Inspect tracked status or pane output before making claims about state.
7. Interact with `send-keys` when input is needed.
8. Clean up sessions that are no longer needed.

## Decision Rule

If a finite command will run long enough that a normal tool call is unsuitable, use `start_tmux_job` and then wait or watch it.

If a command is expected to run continuously, wait for input, display ongoing output, or require later interaction, use a persistent tmux session.

If a command runs to completion promptly and only prints final output, use normal shell execution.
