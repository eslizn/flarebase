---
sidebar_position: 2
---

# 数据隔离与多租户

一次 FlareBase 部署有一个主数据库。用户和工作区可以共用一张表，同时不被授权读写彼此的行。这是**逻辑隔离**，由应用访问规则执行。工作区 ID 不会创建数据库、分配独立容量或授予访问权。

## 把读写限定到同一个所有者 \{#scope-reads-and-writes-to-the-same-owner\}

用户拥有的记录保存所有者 ID，并与已认证用户比对。服务端在插入时设置所有者，在更新时保留它；客户端不能靠在请求体里发送 ID 来选择所有者。

```typescript
import { defineConfig } from '@eslizn/flarebase';

export default defineConfig({
  release: true,
  database: {
    tables: {
      notes: {
        schema: {
          ownerId: { type: 'string' },
          text: { type: 'text', required: true },
        },
        indexes: [{ fields: ['ownerId'] }],
        access: {
          read: (auth, row) => auth !== null && auth.id === row.ownerId,
          insert: (auth) => auth !== null,
          update: (auth, row) => auth !== null && auth.id === row.ownerId,
          delete: (auth, row) => auth !== null && auth.id === row.ownerId,
        },
        handlers: {
          hooks: {
            beforeInsert(auth) {
              if (!auth) throw new Error('A signed-in owner is required.');
              return { ownerId: auth.id };
            },
            beforeUpdate(_auth, previous) {
              return { ownerId: previous.ownerId };
            },
          },
        },
      },
    },
  },
});
```

用客户端过滤缩小查询范围，而不是用它做授权：

```typescript
const notes = await client.table('notes').where('ownerId', '==', userId).getList();
```

调用方可以省略或改掉这个过滤。读取规则仍然作用于客户端表 API 返回的每一行，包括搜索和计数。

## 显式建模工作区成员关系

共享工作区时，在每条被拥有的行上保存工作区 ID，并用受信任的成员数据校验调用方角色。读取、更新和删除都应用这条规则。插入规则收到的是调用方，不是新行：在任何写入之前，于服务端插入钩子或受信任函数中校验目标工作区。同样，不要让普通更新把一行改派到另一个工作区。把转移做成单独的、明确授权的操作。

常用的租户查询把工作区 ID 放进索引。至少用两个租户测试：成员应能使用自己工作区里被允许的记录，并且不能通过直接读取、列表、计数、搜索或关系展开拿到其他租户的行。

## 把特权路径分开

不要把 Service Key 放进客户端应用。受信任函数和限定范围的 Service Key 使用自己的授权，因此任何代表调用方做特权工作的函数都要显式检查工作区成员关系。只授予集成所需的表范围。

租户共享这次部署的数据库，也就共享它的容量和故障域。如果项目要求租户拥有物理上分开的数据库或独立故障域，给他们各自的 FlareBase 部署，而不是用行级规则充当物理隔离。

- [访问规则](/docs/database/access-rules)
- [数据库内部结构](/docs/architecture/database-internals)
- [数据库限额](/docs/database/limits)
