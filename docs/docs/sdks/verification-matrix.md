---
sidebar_position: 2
title: SDK Verification Matrix
description: FlareBase SDK and published package verification.
---

# SDK Verification Matrix

| Check | Repository entry point | Coverage |
| --- | --- | --- |
| Unit tests | `pnpm test:unit` | JavaScript and TypeScript SDK behavior in the workspace |
| SDK end-to-end suites | `scripts/run-with-services.mjs` | JavaScript and React Native requests against a local test server |
| Contract checks | `node scripts/sdk-role-contracts.mjs verify` and `node tools/sdk-codegen/test-wrappers.ts` | SDK role boundaries and generated HTTP routes |
| Package smoke test | `.github/workflows/flarebase.yml` | Installs the published package in a separate project and checks its SDK, API, and dashboard entry points |

See `docs/development/sdk-e2e.md` for the commands to run the end-to-end suites. See the [Deployment guide](/docs/getting-started/deployment) for the available production targets.
