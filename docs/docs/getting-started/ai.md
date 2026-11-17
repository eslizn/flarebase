---
sidebar_position: 5
title: Use FlareBase With AI
---

# Use FlareBase With AI

Install and initialize the Git package using the [Quickstart](/docs/getting-started/quickstart). The initializer adds project guidance in `AGENTS.md` and `.github/copilot-instructions.md`.

Use `flarebase.config.ts`, `functions/`, and the project scripts to explain the application to a coding agent. Choose SDK entry points by runtime.

- Browser code uses `flarebase/web`.
- React Native applications use `flarebase/react-native`.
- Trusted backend automation uses `flarebase/admin` and keeps service keys on the server.
- Server code acting on the current session uses `flarebase/ssr`.

Use `npm run flarebase -- --help` to discover project commands. Configuration and access rules are documented in the [config reference](/docs/server/config-reference).
