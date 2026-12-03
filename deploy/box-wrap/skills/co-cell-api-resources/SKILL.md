---
name: co-cell-api-resources
description: Discover and query the API resources granted to the current CoCell project.
---

Run `co-cell api list` to see the available resource names and descriptions.
Use the resource's documented read endpoint with `co-cell api get RESOURCE '/path?key=value'`.
Quote paths containing query parameters and URL-encode parameter values.
CoCell identifies the Sandbox and applies project permissions and upstream credentials automatically.
