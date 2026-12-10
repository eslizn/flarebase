# @flarebase/smoke-gen

## 职责

按 OpenAPI 为每个端点生成冒烟测试：正常请求、需要身份时的未认证请求，以及有请求体时的错误输入。

## 边界

只在框架仓库里运行。生成的测试放在 `packages/server/test/integration/generated/`，不改变运行时行为。

## 入口

`pnpm --dir tools/smoke-gen generate`。可选 `--spec <path-to-spec.json>`。默认读取本地 Miniflare 的 `/openapi.json`。

## 契约

每个纳入的端点按规格生成上述三类断言。跳过的端点写入同目录的 `smoke-skip-report.json`。

## 失败

读不到规格时，命令在写测试前抛出。跳过的端点记在 `smoke-skip-report.json`，不记成已覆盖。
