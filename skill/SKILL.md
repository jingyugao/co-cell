---
name: co-cell
description: Use the CoCell operator CLI to check connectivity, inspect or take over a session, stop a dedicated Claude worker, or run Claude, Codex and commands in a CoCell project.
---

# CoCell

## Connect

Run `cocell connect` to verify access using `COCELL_SERVER_URL` (HTTPS origin) and the operator's `COCELL_ACCESS_TOKEN`. Use `~/.local/bin/cocell` if the CLI is outside PATH. The check saves no credentials. If either variable is missing, ask the operator to set it in the environment that launches Claude Code. Never print the token or ask for it in chat.

## Take over a session

Use the exact CoCell project and session IDs. Check the current writer before continuing a conversation in its original Box.

```sh
cocell takeover-status "$PROJECT_ID" "$SESSION_ID"
```

Proceed only when `occupancy` is `idle` and the human has yielded. Use the returned `snapshot` as `SNAPSHOT`. On a conflict, read status again and reassess. For a busy writer, ask the original client to finish its turn.

```sh
cocell takeover "$PROJECT_ID" "$SESSION_ID" --to client --expected "$SNAPSHOT" --prompt "$PROMPT"
```

Use `--to local` without a prompt for a human to enter one continuation in an interactive terminal. Execution stays in the Box.

Only on explicit authorization to terminate the dedicated Claude worker, verify `killable: true` and use a fresh snapshot and the operator's reason. Killing does not transfer control. Check status again.

```sh
cocell takeover-kill "$PROJECT_ID" "$SESSION_ID" --force --expected "$SNAPSHOT" --reason "$REASON"
```

## Run in a project

Select a unique project name or exact ID. Choose one non-interactive command. These start separate processes. Local projects run with the current user's permissions.

```sh
cocell --proj "$PROJECT" claude -p 'Summarize the working tree'
cocell --proj "$PROJECT" codex exec 'Summarize the working tree'
cocell --proj "$PROJECT" -- git status --short
```

Put CLI options such as `--timeout-ms 120000` or `--detach` before the engine or `--`. Arguments after that pass through unchanged. There is no stdin or PTY. For detached or uncertain results, check `cocell --proj "$PROJECT" exec receipt --request-id "$REQUEST_ID" --json` before considering another submission.
