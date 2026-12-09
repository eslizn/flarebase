---
sidebar_position: 7
---

# 国际化指南

FlareBase 文档使用 Docusaurus i18n：

- `defaultLocale: 'en'`
- `locales: ['en', 'zh-Hans']`

导航栏的语言下拉菜单在英文和简体中文之间切换。没有中文文件的页面仍显示英文。

## 翻译一页

1. 从 `docs/docs/**` 复制英文原文。
2. 放到 `docs/i18n/zh-Hans/docusaurus-plugin-content-docs/current/` 下的相同相对路径。
3. 翻译叙述文字。命令、API 字段和 SDK 示例保持原来的语法。
4. 保持标题层级，方便两种语言对照。

导航栏、页脚和侧边栏分类标签位于：

```text
docs/i18n/zh-Hans/docusaurus-theme-classic/navbar.json
docs/i18n/zh-Hans/docusaurus-theme-classic/footer.json
docs/i18n/zh-Hans/docusaurus-plugin-content-docs/current.json
```

标签变化后重新生成这些 JSON：

```bash
pnpm --filter docs exec docusaurus write-translations --locale zh-Hans
```

请检查 diff。`write-translations` 会把未翻译的文案重置成英文，也可能覆盖已经完成的翻译。不要把 `--locale` 放在 `pnpm --filter docs write-translations --` 后面，当前的 pnpm 会把该参数当成路径。

## 再增加一种语言

1. 修改 `docs/docusaurus.config.ts`：

```ts
i18n: {
  defaultLocale: 'en',
  locales: ['en', 'zh-Hans', 'ja'],
}
```

2. 生成翻译骨架：

```bash
pnpm --filter docs exec docusaurus write-translations --locale ja
```

3. 在 `docs/i18n/ja/docusaurus-plugin-content-docs/current/` 下添加译文。
4. 构建并检查两种语言：

```bash
pnpm --filter docs build
```

## 翻译约定

- 技术名词保持一致（`database.tables`、数据库订阅、Room、Service Key）。
- `@eslizn/flarebase` 增减入口时，同步更新 SDK 概览和分层矩阵。
- 不翻译 CLI 参数和 API 字段名。
- 叙述尽量简短，英文标识符放在反引号里。
- 行为变化时，更新每一种已启用的语言。
- 提交 PR 前运行 `pnpm --filter docs verify`。
