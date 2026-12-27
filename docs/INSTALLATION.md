# 示例商城 安装指南

版本：0.9.0（Phase 8 测试与交付基础版）

> 当前版本已完成 Phase 1 至 Phase 8 的基础工程闭环，但真实支付、供应商、邮件、Telegram/S+T 和社交登录仍需第三方资料与凭据。未经单独审计和批准，不得直接部署到现有 LLX 生产 VPS，也不得修改 LLX Mail、LLX ID、现有 DNS 或 Nginx。

## 1. 环境要求

- Node.js 20 或更高版本
- npm 10 或更高版本
- PostgreSQL 16 或更高版本
- Redis 7 或兼容服务
- Docker 与 Docker Compose（本地开发可选）

## 2. 获取源码

解压源码 ZIP 后进入项目目录：

```bash
cd llx-store
npm install
```

## 3. 配置环境变量

```bash
cp .env.example .env
cp .env.example apps/api/.env
cp apps/storefront/.env.example apps/storefront/.env.local
cp apps/admin/.env.example apps/admin/.env.local
cp apps/worker/.env.example apps/worker/.env
```

本地开发可以使用示例值。任何共享、测试或生产环境都必须替换数据库密码、`APP_SECRET` 和管理员密码。

## 4. 启动 PostgreSQL 与 Redis

```bash
docker compose up -d postgres redis
docker compose ps
```

Compose 只把 PostgreSQL 和 Redis 绑定到 `127.0.0.1`，适合本地开发，不应直接暴露到公网。

## 5. 数据库迁移与种子

```bash
npm run db:generate
npm run db:migrate:deploy

PLATFORM_ADMIN_EMAIL=admin@example.com \
PLATFORM_ADMIN_PASSWORD='replace-with-a-strong-password' \
npm run db:seed
```

种子会创建示例独立店、分销店、品牌店、商品、优惠券、支付/供应商/会员/插件和商品库示例数据。种子禁止在生产环境运行。

## 6. 类型检查、测试与构建

```bash
npm run typecheck
npm test
npm run build
```

## 7. 本地启动

分别在四个终端运行：

```bash
npm run dev:api
npm run dev:worker
npm run dev:storefront
npm run dev:admin
```

默认地址：

- 店铺前台：`http://localhost:3000`
- 管理后台：`http://localhost:3100`
- API：`http://localhost:4000`
- API 健康检查：`http://localhost:4000/health`
- API 就绪检查：`http://localhost:4000/ready`

## 8. 健康检查

服务启动后执行：

```bash
npm run health:check
```

如端口不同，可设置 `API_URL`、`STOREFRONT_URL` 和 `ADMIN_URL`。

## 9. 常见问题

### Prisma 无法连接数据库

检查 PostgreSQL 是否启动、`DATABASE_URL` 是否正确、数据库用户是否有迁移权限。

### 前台无法读取商品

检查 API 是否运行、前台 `NEXT_PUBLIC_API_URL` 是否正确、开发店铺 slug 是否为 `demo`。

### 管理员无法登录

确认种子执行时提供了 `PLATFORM_ADMIN_EMAIL` 和至少 12 位的 `PLATFORM_ADMIN_PASSWORD`，并检查邮箱是否已验证。

### 生产环境启动被拒绝

这是预期保护。生产环境禁止开发店铺 Header、开发认证令牌暴露和 Mock 支付密钥，并要求 Redis。
