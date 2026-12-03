---
name: co-cell-mysql
description: Query MySQL through the CoCell CLI with a project-authorized login path.
---

Run `co-cell tool list` and use the MySQL login-path name that corresponds to the requested database. Run read-only queries with `co-cell mysql --login-path=NAME -e 'SELECT 1'`. Ask which login path to use if the request is ambiguous.
