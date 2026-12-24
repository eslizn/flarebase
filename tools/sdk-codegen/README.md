# @flarebase/sdk-codegen

## 职责

从 OpenAPI 生成 TypeScript SDK 的 Core 接口和 HTTP 实现。手写的 QueryBuilder 等封装调用这些生成结果，不反过来改规格。

## 边界

只在框架仓库里运行。生成物不是业务项目要编辑的配置。`packages/sdk/contracts/role-contracts.json` 也不是本工具的输入；它登记端到端测试角色，由 `scripts/sdk-role-contracts.mjs` 核对测试文件是否还在。

## 入口

`pnpm --dir tools/sdk-codegen generate`，即 `tsx generate.ts`。

## 契约

输入是仓库里的 `packages/server/openapi.json`。更新路由后，从开启管理端的本地 Worker 读取 `/openapi.json`，仅移除请求专属的顶层 `servers`，再更新提交的规格和生成物。服务端集成测试会比对其余完整内容。输出是生成的 Core 接口和 HTTP 实现；手写的 QueryBuilder 调用这些生成结果。

## 失败

读不到 OpenAPI 时，命令在写文件前抛出。写出过程中失败会停在当前文件，已经写过的生成文件不会自动回滚。
