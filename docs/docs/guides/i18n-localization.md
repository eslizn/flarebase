---
sidebar_position: 7
---

# i18n & Localization Guide

FlareBase docs use Docusaurus i18n:

- `defaultLocale: 'en'`
- `locales: ['en', 'zh-Hans']`

The navbar locale dropdown switches between English and Simplified Chinese. A page without a Chinese file stays in English.

## Add a Translated Page

1. Copy the English source from `docs/docs/**`.
2. Place it at the same relative path under `docs/i18n/zh-Hans/docusaurus-plugin-content-docs/current/`.
3. Translate prose. Keep commands, API fields, and SDK samples in their original syntax.
4. Keep the heading outline so the two locales stay comparable.

Navbar, footer, and sidebar category labels are in:

```text
docs/i18n/zh-Hans/docusaurus-theme-classic/navbar.json
docs/i18n/zh-Hans/docusaurus-theme-classic/footer.json
docs/i18n/zh-Hans/docusaurus-plugin-content-docs/current.json
```

Regenerate those JSON files when labels change:

```bash
pnpm --filter docs exec docusaurus write-translations --locale zh-Hans
```

Review the diff. `write-translations` resets untranslated messages to the English source and can overwrite finished translations.

## Add Another Locale

1. Update `docs/docusaurus.config.ts`:

```ts
i18n: {
  defaultLocale: 'en',
  locales: ['en', 'zh-Hans', 'ja'],
}
```

2. Generate translation scaffolding:

```bash
pnpm --filter docs exec docusaurus write-translations --locale ja
```

3. Add localized docs under `docs/i18n/ja/docusaurus-plugin-content-docs/current/`.
4. Build and check both locales:

```bash
pnpm --filter docs build
```

## Translation Rules

- Keep technical terms consistent (`database.tables`, Database Subscriptions, Room, Service Key).
- Update the SDK overview and layer matrix when `@eslizn/flarebase` adds or changes an entry point.
- Do not translate CLI flags or API field names.
- Prefer concise prose and keep English identifiers in backticks.
- Update every enabled locale when behavior changes.
- Run `pnpm --filter docs verify` before opening a PR.
