# 林惜集团 部署与回滚指南

> 本指南是隔离部署参考，不授权直接部署到现有 LLX 生产 VPS。部署前必须单独审计资源、端口、域名、数据库、Redis、Nginx、TLS、备份和回滚方案，并取得明确批准。不得修改 LLX Mail、LLX ID、现有 DNS 或现有 Nginx 配置。

## 1. 推荐拓扑

```text
客户/管理员
  -> HTTPS 反向代理
     -> 店铺前台 Next.js
     -> 管理后台 Next.js
     -> API Fastify
        -> PostgreSQL
        -> Redis / BullMQ Worker
        -> 对象存储（后续接入）
```

API、Worker、前台和后台应使用独立进程或容器。PostgreSQL 与 Redis 不应直接暴露公网。

## 2. 部署前检查

- 确认目标服务器与现有生产服务隔离。
- 确认域名、DNS、TLS 和反向代理方案。
- 准备生产数据库、Redis、备份目录和日志目录。
- 准备强密码、`APP_SECRET` 和第三方凭据。
- 确认真实支付、邮件、供应商和社交登录是否已完成沙箱联调。
- 完成备份和恢复演练。

## 3. 构建

```bash
npm ci
npm run db:generate
npm run typecheck
npm test
npm run build
```

## 4. 数据库迁移

迁移前先备份：

```bash
DATABASE_URL='postgresql://...' npm run db:backup
DATABASE_URL='postgresql://...' npm run db:migrate:deploy
```

迁移账号与 API 运行时账号应分离。运行时账号参考 `infrastructure/postgres/roles.sql`。

## 5. 启动服务

示例进程：

```bash
NODE_ENV=production npm --workspace @llx/api run start
NODE_ENV=production npm --workspace @llx/worker run start
npm --workspace @llx/storefront run start
npm --workspace @llx/admin run start
```

仓库中的 `infrastructure/nginx/` 与 `infrastructure/systemd/` 只是示例，部署时必须按目标环境审查后调整，不能直接覆盖现有生产配置。

## 6. 发布验证

```bash
API_URL=https://api.example.com \
STOREFRONT_URL=https://shop.example.com \
ADMIN_URL=https://admin.example.com \
npm run health:check
```

还应验证：

- 首页、商品、购物车、结算和登录
- 管理后台登录和权限
- 测试订单、支付回调和履约
- 店铺域名解析和跨店铺隔离
- Worker 任务、日志和告警
- 数据库备份文件和校验和

## 7. 回滚原则

- 应用代码可回滚到上一版本构建产物。
- 数据库迁移通常不能简单逆向执行；涉及破坏性迁移时必须依赖备份恢复或前向修复。
- 回滚前停止写入流量，确认订单、支付和履约状态。
- 不得在未确认数据兼容性的情况下直接降级 API 或 Worker。
- 回滚后重新执行健康检查和关键业务验证。

## 8. 回滚步骤

1. 宣布维护窗口并停止新订单或切换只读状态。
2. 备份当前数据库和日志。
3. 停止 API 与 Worker，保留前台维护页。
4. 恢复上一版本应用构建产物和配置。
5. 如迁移不兼容，在隔离环境验证备份恢复后再恢复生产数据库。
6. 启动 API、Worker、前台和后台。
7. 执行健康检查、登录、商品、订单和支付状态核对。
8. 记录回滚原因、影响范围和后续修复计划。

## 9. 禁止事项

- 未审计直接部署到现有生产 VPS。
- 修改 LLX Mail、LLX ID、现有 DNS 或 Nginx。
- 使用开发密码、Mock 支付或开发店铺 Header 上线。
- 未备份直接执行生产迁移。
- 把数据库或 Redis 端口暴露公网。
