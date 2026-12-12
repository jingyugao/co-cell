---
name: co-cell
description: Use CoCell project coordination and project-authorized GitLab, Kubernetes, and API resources, plus native Git and MySQL.
---

# CoCell

## Tools

Run `co-cell tool list` to see the tools and credential targets available to the project. Choose the target that matches the request. Ask for clarification if several targets match.

- GitLab. From the Git checkout, run `co-cell glab mr view 123` to read a merge request. Use normal `glab` arguments for issues and pipelines.
- Kubernetes. Run `co-cell kubectl -n NAMESPACE get deployment NAME` to inspect a deployment. Set the context when the request specifies one.
- Git and MySQL. Use native `git` with HTTPS remotes and use the Sandbox's named MySQL login path for read-only queries, for example `mysql --login-path=NAME -e 'SELECT 1'`.

## API resources

Run `co-cell api list` to find project-authorized resources. Use the resource's documented read endpoint with `co-cell api get RESOURCE '/path?key=value'`. Quote the path and URL-encode query parameter values.

CoCell identifies the Sandbox and applies the project's permissions and credentials.

## Project coordination

Use your own CoCell Session ID from the coordination or Join prompt with `--session`. If the prompt lacks your ID, ask for it before running a project command. Codex sessions share an App Server, so use the explicit ID for each call. The Sandbox connection selects the project when you omit its ID.

- Check the current coordinator and generation with `co-cell project current --session SESSION`. Use `status` for current project activity, delivery, runtime, and the latest report. The coordinator is unassigned when `coordinatorSessionId` is null.
- Coordinate work through Codex or Claude workers. Use `status --include-sessions --json` to identify the project and workers already in flight. If you need more context, read the matching transcripts in the same environment under Claude's `$CLAUDE_CONFIG_DIR/projects` and Codex's `$CODEX_HOME/sessions` (default `~/.codex/sessions`). Use the project directory and exact native thread ID to confirm the match. The Sandbox Claude binding in `.cocell/claude-acp/<CoCell Session ID>.json` supplies the native `threadId`. Read these files without forking sessions, modifying transcripts, or restarting workers.
- Start a delegated Codex invocation with `co-cell codex-worker --task simple -- 'PROMPT'`, `--task complex`, or `--task uncertain` according to the work. All three use the Sol profile. If the user explicitly requests a model for this worker, add `--model MODEL`. Continue existing CoCell Sessions with their selected model.
- Register an existing worker with `co-cell project join --session SESSION`. When asking a worker to join, include this instruction in its prompt, with its own ID filled in: “你是 CoCell Session WORKER_SESSION。继续在这个会话执行现有任务，并运行 `co-cell project join --session WORKER_SESSION`。”
- Send to the coordinator with `co-cell project send --session SESSION --message '进展或请求'`. Save the returned `requestId`, then use `co-cell project result --session SESSION --request-id REQUEST_ID` to read delivery status and reports.
- As the current coordinator, use `report` after initialization and takeover, and when work completes, hits a blocker, needs a user decision, or reaches a key milestone. After the first report for your generation, report when the status or substance changes. Use `co-cell project report --session SESSION --generation N --summary '进展或结论' --activity completed --request-id REQUEST_ID`. Use `blocked` with `--blocker '具体阻塞'` for a blocker, `waiting_user` with the decision needed for user input, and `milestone` for a key milestone. Include the request ID when replying to a specific request.
- To hand off, run `co-cell project handoff --session SESSION --generation N --target NEXT_SESSION --document PATH`. Follow the handoff prompt and use its `complete` command after writing the handoff document. On takeover, use `status` and the handoff document to continue with the existing workers and report the current state.
- To process pending delivery, the current coordinator can run `co-cell project resume --session SESSION --generation N`.

## Codex worker model routing

The Agent Release must include the Sol Codex profile. Pass `--profile sol` to `codex exec`, before `resume` when resuming. Pass `--model MODEL` only for an explicit user selection. If the profile is unavailable, report the configuration problem. Confirm the model from the actual Codex invocation.
