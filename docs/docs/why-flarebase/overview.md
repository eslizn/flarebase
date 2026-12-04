---
sidebar_label: Overview
slug: /why-flarebase
title: Why FlareBase?
sidebar_position: 0
---

# Why FlareBase?

FlareBase is an open-source backend for Cloudflare Workers. It provides authentication, a primary D1 database, object storage, realtime, and functions in a TypeScript project. Durable Objects support features such as Room and Live as well as opt-in SQLite business tables.

## One Business-Table Catalog

Application tables live under `database.tables` and default to D1. A table with `storage: 'do'` uses one dedicated SQLite Durable Object, not one database per tenant. Authentication and control state stay in D1 and are not exposed through the table API. Application access rules provide logical isolation between users and workspaces. Tenants share capacity, so measure representative load and choose separate deployments when you need independent resources.

[Data Isolation](/docs/why-flarebase/data-isolation) · [Cost Analysis](/docs/why-flarebase/cost-analysis)

## Develop Locally, Deploy to Cloudflare or Docker

```bash
npm run flarebase -- dev --env-file .env.local
npm run flarebase -- deploy --env-file .env.worker
npm run flarebase -- docker run --env-file .env.container
```

Create separate private files from `.env.example`. A 1.0 deployment needs its
own Cloudflare resources or Docker volume; it does not adopt 0.5 deployments.
See the [migration guide](/docs/guides/migration) before switching traffic.

## Built-in Multiplayer Room

FlareBase Room uses Durable Objects to coordinate real-time application state:

- **Server-authoritative state** — clients send actions, server validates and mutates
- **Delta broadcasting** — only changed fields sent, not full state
- **Three state areas** — shared, player (private), server-only

[Explore Room →](/docs/room)

---

## Contract and Drift Guardrails

FlareBase keeps its spec-backed HTTP surface close to the server implementation.
Hono routes and Zod schemas feed the OpenAPI document, which in turn generates
the transport core shared across the SDKs.

```
Server route definition (Hono + Zod)
    │
    ├──→ Runtime validation       (where a route declares a Zod schema)
    ├──→ OpenAPI document         (spec-backed routes)
    ├──→ Generated SDK cores      (HTTP method/path/query/body bindings)
    └──→ Generated smoke tests    (regenerated and diff-checked in CI)
```

Public SDK clients also contain hand-written behavior such as token storage,
auth side effects, database subscriptions, Room, push, CAPTCHA, and App
Functions helpers. Those surfaces require deliberate implementation and tests;
code generation alone cannot guarantee their parity.

**When adding a new spec-backed endpoint**, the repository workflow is:

| Step | What happens |
| --- | --- |
| Define route and schema | The server owns the runtime behavior and OpenAPI contract |
| Regenerate | SDK HTTP cores and generated smoke tests are updated from OpenAPI |
| Expose public behavior | Hand-written client entrypoints are updated where needed |
| Add conformance coverage | Language-specific tests cover the public surface |
| Run CI drift checks | Regeneration must leave the committed generated paths clean |

**What this means for you:**

- **Generated transport drift is difficult to miss.** CI regenerates the cores
  and smoke tests and rejects committed-output differences.
- **Runtime inputs are validated where route schemas declare the contract.**
- **Public client parity remains test-driven.** Hand-written platform behavior
  is covered by SDK unit, E2E, and role-contract suites rather than assumed.
- **Performance and security have dedicated checks.** Their result belongs to
  the exact commit and CI run, not to a permanent blanket certification.

The generated core therefore makes HTTP contract drift hard; it does not make
every public SDK surface automatically identical. See
[SDK Architecture](/docs/sdks/architecture) and
[SDK Verification Matrix](/docs/sdks/verification-matrix) for the exact model
and checked-in evidence.

---

## JavaScript and TypeScript SDKs

FlareBase includes JavaScript and TypeScript SDKs for Web, Node.js, and React Native. Install the pinned Git dependency once and import the appropriate entry point. See the [SDK Overview](/docs/sdks).

---

## Why It Also Fits AI Coding

This architecture also makes FlareBase a strong fit for AI-assisted development. Instead of splitting your backend across dashboard clicks, policy DSLs, and project-side state, FlareBase keeps more of the contract in code.

Schema, access rules, hooks, functions, and type generation can stay in one repo and one TypeScript workflow. That lets an agent update the backend in one patch and makes review, diffs, and iteration much simpler.

For the practical routing rules that keep agents on the right SDK and trust boundary, see [Use FlareBase With AI](/docs/getting-started/ai).
