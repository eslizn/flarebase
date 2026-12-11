# @flarebase/smoke-gen

## 职责

按 OpenAPI 为每个端点生成冒烟测试：正常请求、需要身份时的未认证请求，以及有请求体时的错误输入。

## 边界

只在框架仓库里运行。生成的测试放在 `packages/server/test/integration/generated/`，不改变运行时行为。

## 入口

`pnpm --dir tools/smoke-gen generate`。默认读取仓库里的 `packages/server/openapi.json`，不需要启动 Worker。用 `--spec <path-to-spec.json>` 可指定其他本地规格文件。

## 契约

每个纳入的端点按规格生成上述三类断言。跳过的端点写入同目录的 `smoke-skip-report.json`。

## 失败

读不到规格时，命令在写测试前抛出。跳过的端点记在 `smoke-skip-report.json`，不记成已覆盖。
