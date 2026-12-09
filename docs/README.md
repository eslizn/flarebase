# FlareBase Docs

Docusaurus-based docs site for FlareBase.

## Ownership

- `docs/` owns public product docs: guides, configuration usage, API reference prose, SDK setup, and architecture explanations meant for users.
- `packages/server/openapi.json` owns the machine-readable HTTP contract.
- Internal architecture and governance notes are maintained separately from the public docs source of truth.

## Prerequisites

- Node.js 26+ (the development version is pinned in `.node-version`)
- pnpm 9+

## Install

```bash
pnpm install
```

This docs workspace is maintained with `pnpm` only.

## Local Development

```bash
pnpm --filter docs start
```

Local search is enabled in the docs navbar. Use `Cmd+K` / `Ctrl+K` to open it.
The dev server refreshes a local search snapshot before startup so navbar search works during development too.

## Build

```bash
pnpm --filter docs build
```

This generates static output in `docs/build`, including the local search index.

## M25 Verification

```bash
pnpm --filter docs verify:m25
```

Checks:

- locale config (`en`, `zh-Hans`) and the navbar locale dropdown
- SDK tab blocks include 5 languages

## Full Docs Verification

```bash
pnpm --filter docs verify
```

Checks:

- landing/home marketing copy stays aligned with shared docs metadata
- OAuth provider docs, positions, and count copy stay in sync
- manual sidebar IA, category metadata, and ordered docs remain valid
- CLI command families and documented examples stay aligned with the shipped CLI surface
- Admin dashboard route coverage stays aligned with the shipped dashboard

## OAuth Docs Verification

```bash
pnpm --filter docs verify:oauth-docs
```

Checks:

- OAuth provider docs and their sidebar positions stay in sync
- shared provider count copy stays aligned across the docs surface

## Sidebar Coverage Verification

```bash
pnpm --filter docs verify:sidebar
```

Checks:

- every visible doc is included exactly once in `sidebars.ts`
- every visible doc keeps a `sidebar_position`
- every docs category keeps `_category_.json` metadata
- legacy pre-split Why FlareBase paths stay removed

## CLI Docs Verification

```bash
pnpm --filter docs verify:cli-docs
```

Checks:

- every top-level CLI command registered in `packages/cli/src/index.ts` is documented in the CLI overview and reference
- documented CLI command sections include examples for the subcommands shipped in each command file

## Admin Dashboard Docs Verification

```bash
pnpm --filter docs verify:admin-dashboard
```

Checks:

- every shipped admin dashboard page route is listed in the navigation map doc
- sidebar labels and routes stay aligned with the admin dashboard navigation map

## Cloudflare Pages Deployment

FlareBase docs are designed for Cloudflare Pages (`flarebase.example`).

Recommended Pages settings:

- Framework preset: `None`
- Build command: `pnpm install --frozen-lockfile && pnpm --filter docs build`
- Build output directory: `docs/build`
- Root directory: repository root
- Node.js: use the root `.node-version` (26), or set `NODE_VERSION=26` if the Pages project overrides it

Preview URLs are provided automatically per PR in Cloudflare Pages.

## i18n

Current locales:

- English (`en`, default)
- Simplified Chinese (`zh-Hans`)

The navbar locale dropdown switches locales. Untranslated Markdown falls back to English. Chinese pages live under `docs/i18n/zh-Hans/docusaurus-plugin-content-docs/current/`. Navbar, footer, and sidebar labels live in the JSON files next to that tree.

Add another locale:

1. Edit `docs/docusaurus.config.ts` and append the locale code.
2. Run `pnpm --filter docs exec docusaurus write-translations --locale <locale>`.
3. Add localized docs under:
   `docs/i18n/<locale>/docusaurus-plugin-content-docs/current/`
4. Build and validate.

## Translation Contribution Guide

- Keep commands/API fields in English with backticks.
- Keep SDK examples in original language syntax.
- Match section structure with English source docs.
- Run `pnpm --filter docs verify:m25` before commit.
- Run `pnpm --filter docs verify:oauth-docs`.
- Run `pnpm --filter docs verify:sidebar`.

## Versioning

The unversioned docs describe the current implementation on `master`.
A source merge is not a release: GitHub Packages `canary` updates after CI,
and `latest` is published separately. Installation examples use `@eslizn/flarebase`.

Do not create `versioned_docs/`, `versioned_sidebars/`, or `versions.json` until
the project adopts an explicit documentation-versioning policy.
