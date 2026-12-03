---
sidebar_position: 1
---

# Security Model

FlareBase uses one primary database per deployment. Business tables are exposed only when defined in `database.tables`. The client table API cannot select internal auth or control tables, a different database, or a provider.

## Application Requests

FlareBase resolves the authenticated caller before invoking a table access rule. Rules can compare `auth.id` to the row's owner or use verified membership data to authorize workspace access. In release mode, a missing rule denies ordinary access. A rule must return `true` for the requested operation; filter conditions supplied by a client are not authorization.

Read authorization also applies to lists, counts, search, and expanded relations. A related row is checked against its own table's rule. Ownership and workspace fields should be assigned and preserved by trusted write logic. An insert rule does not receive the new row; use an insert hook or a trusted function to verify a user-specified destination. See [Database Access Rules](/docs/database/access-rules) and [Data Isolation](/docs/why-flarebase/data-isolation).

## Privileged Requests

Trusted functions and valid Service Keys operate under separate authorization. A Service Key must have the required table scope for its operation; it does not grant access to internal tables through the business API. Keep keys on the server and do not put them in browser or mobile code. If a trusted function performs an action on behalf of a user, that function must verify the user's permission before running privileged operations. [Service Keys](/docs/server/service-keys) describes the scopes and rotation process.

The public table API takes structured query options, not raw SQL. A workspace ID does not allocate separate data storage or grant access to that workspace. Use separate deployments when physical or operational separation is required.

## Authentication and Abuse Protection

Authentication access rules and rate limits protect authentication endpoints. Configure [CAPTCHA](/docs/authentication/captcha) when an authentication action also needs a human-verification challenge. CAPTCHA is not a substitute for authentication or authorization.
