---
name: co-cell
description: Use CoCell project coordination and project-authorized GitLab, Kubernetes, MySQL, and API resources.
---

# CoCell

## Tools

Run `co-cell tool list` to see the tools and credential targets available to the project. Choose the target that matches the request. Ask for clarification if several targets match.

- GitLab. From the Git checkout, run `co-cell glab mr view 123` to read a merge request. Use normal `glab` arguments for issues and pipelines.
- Kubernetes. Run `co-cell kubectl -n NAMESPACE get deployment NAME` to inspect a deployment. Set the context when the request specifies one.
- MySQL. Use the project's configured login path for read-only queries, for example `co-cell mysql --login-path=NAME -e 'SELECT 1'`.

## API resources

Run `co-cell api list` to find project-authorized resources. Use the resource's documented read endpoint with `co-cell api get RESOURCE '/path?key=value'`. Quote the path and URL-encode query parameter values.

CoCell identifies the Sandbox and applies the project's permissions and credentials.

## Project coordination

Use your own CoCell Session ID from the coordination or Join prompt with `--session`. If the prompt lacks your ID, ask for it before running a project command. Codex sessions share an App Server, so use the explicit ID for each call. The Sandbox connection selects the project when you omit its ID.

- Check the current coordinator and generation with `co-cell project current --session SESSION`. Use `status` for current project activity, delivery, runtime, and the latest report. Add `--include-sessions` when you need individual sessions.
- Register an existing worker with `co-cell project join --session SESSION`. When asking a worker to join, include this instruction in its prompt, with its own ID filled in: “你是 CoCell Session WORKER_SESSION。继续在这个会话执行现有任务，并运行 `co-cell project join --session WORKER_SESSION`。”
- Send to the coordinator with `co-cell project send --session SESSION --message '进展或请求'`. Save the returned `requestId`, then use `co-cell project result --session SESSION --request-id REQUEST_ID` to read delivery status and reports.
- As the current coordinator, post a short report when work completes, hits a blocker, needs a user decision, or reaches a key milestone. Report only when the status or substance changes. Use `co-cell project report --session SESSION --generation N --summary '进展或结论' --activity completed --request-id REQUEST_ID`. Use `blocked` with `--blocker '具体阻塞'` for a blocker, `waiting_user` with the decision needed for user input, and `milestone` for a key milestone. Include the request ID when replying to a specific request.
- To hand off, run `co-cell project handoff --session SESSION --generation N --target NEXT_SESSION --document PATH`. Follow the handoff prompt and use its `complete` command after writing the handoff document. On takeover, use `status` and the handoff document to continue with the existing workers.
- To process pending delivery, the current coordinator can run `co-cell project resume --session SESSION --generation N`.
