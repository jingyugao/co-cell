# Cellbox design in CoCell

CoCell owns projects, sessions, and the binding between a project and its Sandbox. Cellbox owns the Sandbox image, guest process, protected tool execution, and Kubernetes runtime. Sessions in one project share a Sandbox workspace while keeping separate conversation threads.

## Components

| Component | Responsibility |
| --- | --- |
| CoCell backend | Keeps project and session state, requests Box operations, and connects to the Codex App Server in the Sandbox. |
| Cellbox API | Authenticates clients, stores Box and operation state, and applies an admitted profile when creating a Box. |
| ResumablePod controller | Creates and monitors the Kubernetes Pod on the selected node; saves and restores same-node gVisor checkpoints. |
| Cellbox guest | Starts the agent workload, serves workspace and execution requests, and runs admitted tools under the separate debug identity. |

CoCell currently selects Cellbox's `resumable-k8s-pod` provider. Cellbox also has a Docker provider; the node and checkpoint behavior below describes the Kubernetes installation.

## Sandbox composition

Cellbox runs the selected immutable user image and mounts the static Guest. The shared read-only directory supplies the versioned CoCell Harness, Skills, and tool packages. The Harness starts Codex and Claude ACP. Project Agent configuration is applied independently of the image.

## Sandbox runtime and workspace

The Cellbox profile fixes the image, guest configuration, admitted tools, namespace, and node. The current `resumable-k8s-pod` provider creates a ResumablePod on that node. The agent runs in `/home/agent/workspace`; a separate debug identity executes protected tools. The debug home can be supplied by a private host mount whose ownership matches that identity. The agent cannot read that home.

Idle suspension uses a gVisor checkpoint on the same node. The current workspace is part of the Sandbox filesystem, so changing a profile image affects newly created Sandboxes. To move an active project to a new image, the operator takes a workspace backup and uses project rebuild. CoCell creates a candidate Sandbox from the new profile, restores and verifies the OSS archive, then switches the project binding and cleans up the old Sandbox. The `refresh-runtime` operation still requires the same image.

The current ResumablePod, checkpoint, and debug host mount are node-bound. A future disposable-Pod design would need storage for the workspace and debug credentials that is accessible from another node, plus a lifecycle that recreates the Pod from the selected image. Cross-node scheduling is not implemented by the current provider.

## Protected tools and API resources

`co-cell tool list` shows project-authorized tools and credential names. `co-cell <tool>` invokes the selected tool package through Cellbox. CoCell checks project grants before the protected process reads credential files from the debug HOME. Publish native executables with the [tool package publisher](../deploy/scripts/cellbox/publish-tool-packages.ts).

`co-cell api list` and `co-cell api get` use CoCell's resource proxy. The proxy identifies the Sandbox, checks the project role, and applies the configured upstream credentials.
