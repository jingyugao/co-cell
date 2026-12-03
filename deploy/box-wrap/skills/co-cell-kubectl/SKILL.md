---
name: co-cell-kubectl
description: Inspect Kubernetes resources using the current CoCell project's configured access.
---

Run `co-cell tool list` to confirm Kubernetes access. Use `co-cell kubectl` with the namespace and any configured context needed for the request. For example, run `co-cell kubectl -n NAMESPACE get deployment NAME` to inspect one deployment.
