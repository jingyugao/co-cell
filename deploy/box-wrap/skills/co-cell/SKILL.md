---
name: co-cell
description: Use project-authorized CoCell access to inspect GitLab or Kubernetes, query MySQL, and discover or query internal API resources.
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
