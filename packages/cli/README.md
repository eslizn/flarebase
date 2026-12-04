# FlareBase project commands

The private Git package exposes the Node entry point at `flarebase/tooling`. Business projects install `flarebase` and initialize their npm scripts using the [repository quickstart](../../README.md).

```bash
cp .env.example .env.local
npm run dev -- --env-file .env.local
npm run deploy -- --dry-run
npm run docker:build
npm run flarebase -- --help
```

Use `npm run flarebase -- <command>` for type generation, table-level migrations, admin users, secrets, plugins, logs, and portable packaging. There is no framework-level backup, restore, or provider migration command.

```bash
npm run flarebase -- pack --format portable
npm run flarebase -- upgrade v1.0.0 --check
```

Use `npm run flarebase -- <command>` from the source workspace after building the CLI. The source workspace maintains the CLI as an internal package.
