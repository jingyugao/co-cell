---
name: co-cell
description: Use the CoCell operator CLI to check connectivity or run Claude, Codex and commands in a CoCell project.
---

# CoCell

## Check the installation

For the Host APM package, use the absolute path to `scripts/cocell` beside this SKILL.md. To use the short commands below, put its scripts directory first on PATH and check that `command -v cocell` resolves there. Confirm `cocell --version` matches the installed release. If the bundled CLI is missing or mismatched, stop and repair the installation. Do not fall back to another CLI.

For a standalone installation, use `~/.local/bin/cocell` if it is outside PATH. Run `cocell --version` and `cocell doctor` for offline diagnostics. A Host needs a local pairing and `cocell up`, with `codex` or both `claude` and `claude-agent-acp`. Keep operator credentials on the controller. Missing Host tools on a controller are fine.

## Connect from the controller

Use only on the operator host. Run `cocell connect` to verify access using `COCELL_SERVER_URL` (HTTPS origin) and the operator's `COCELL_ACCESS_TOKEN`. The check saves no credentials. If either variable is missing, ask the operator to set it in the environment that launches the agent. Never print the token or ask for it in chat.

## Run a task on a remote Host

On the authorized operator host, use `cocell project list --json` to identify the exact Host project UUID. Each run creates a fresh web session with the selected engine and prints only the reply to stdout. Keep the operator token on the controller.

```sh
cocell session run "$PROJECT_A" --engine codex --message 'Return a synthetic test value' |
  cocell session run "$PROJECT_B" --engine claude-code --stdin
```

Only pipe trusted output intended as the next prompt. Empty input stops before submission. Save the session and turn IDs from stderr. A timeout does not stop the remote task. Use `cocell session result "$SESSION_ID" --turn-id "$TURN_ID"` to read its reply. If no turn ID arrived, inspect the session in the panel before taking any further action. Do not repeat `run` to recover a reply.

## Run in a project

Select a unique project name or exact ID. Choose one non-interactive command. These start separate processes. Cellbox commands run in the remote Box. Host commands require a bound workspace on this machine and run with the current user's permissions. For another Host use `session run` above.

```sh
cocell --proj "$PROJECT" claude -p 'Summarize the working tree'
cocell --proj "$PROJECT" codex exec 'Summarize the working tree'
cocell --proj "$PROJECT" -- git status --short
```

Put CLI options such as `--timeout-ms 120000` or `--detach` before the engine or `--`. Arguments after that pass through unchanged. There is no stdin or PTY. For detached or uncertain results, check `cocell --proj "$PROJECT" exec receipt --request-id "$REQUEST_ID" --json` before considering another submission.
