# LLX Store

一套自己能运营的多店铺商城系统。总部开主站，用户注册后可以
申请开通自己的分站（独立域名、独立后台、按套餐开通功能），
也可以只在平台里入驻当商家卖货。商家和分站是两套东西，
菜单、权限和数据互不混。

商品支持实物、卡密、数字文件、会员和服务类。订单、支付、
发货、售后、财务、库存、营销这些日常经营要用的都在里面，
店铺之间数据隔离。

当前版本 1.2.0。

## 界面

| 商城首页 | 总部后台 |
| --- | --- |
| ![商城首页](docs/screenshots/storefront-desktop.png) | ![总部后台](docs/screenshots/hq-dashboard-desktop.png) |

| 我的分站 | 分站后台 |
| --- | --- |
| ![我的分站](docs/screenshots/customer-my-stores-desktop.png) | ![分站后台](docs/screenshots/branch-dashboard-desktop.png) |

| 手机商城 | 手机客户中心 |
| --- | --- |
| ![手机商城](docs/screenshots/storefront-home-mobile.png) | ![手机客户中心](docs/screenshots/account-mobile.png) |

## 一条命令安装

新服务器（Ubuntu / Debian / CentOS）以 root 执行
（域名换成实际托管地址，`/i` 是安装脚本的短路径）：

```bash
curl -sSL https://github.com/llxqyx/llx-store/releases/download/v1.2.0/install.sh | bash
```

没有 curl 时：

```bash
wget -qO- https://github.com/llxqyx/llx-store/releases/download/v1.2.0/install.sh | bash
```

脚本会自动下载源码包并校验 SHA-256，安装 Node.js、
PostgreSQL、Redis、Nginx，问你域名、网站名称和管理员邮箱，
然后建库、迁移、构建、启动服务、配反向代理。想开 HTTPS
就在询问时选证书（域名要先解析到这台服务器）。

装好后：

- 网站：`https://你的域名`
- 后台：`https://你的域名/admin`
- 管理员账号就是安装时填的邮箱，密码没填的话脚本会在
  结束时显示一次初始密码，登录后请马上改掉并绑定双因素认证。

升级或修复时再执行一遍同一条命令就行，已有密钥、数据库和
上传文件都会保留。

不交互安装：

```bash
curl -sSL https://github.com/llxqyx/llx-store/releases/download/v1.2.0/install.sh | bash -s -- \
  --domain shop.example.com --site-name "我的商城" \
  --admin-email owner@example.com --ssl --yes
```

托管地址、源码包名、校验方式、短路径 `/i` 怎么配，
见 [安装向导与打包说明](docs/安装向导与打包说明.md)。
分站泛域名和通配符证书见
[泛域名与自动SSL教程](docs/泛域名与自动SSL教程.md)。

## 功能大概

- **商城前台**：分类、搜索、商品详情、购物车、结算、订单、
  客户中心、我的分站、商家工作台。模板后台可切换，
  默认简单干净。
- **商品**：多图上传、规格、库存（不填即无限）、排序、
  批量导入导出、上下架。卡密加密导入、自动发货、低库存提醒。
- **订单与支付**：扫码支付（客户提交凭证、管理员确认到账）、
  易支付等渠道的配置入口、退款、售后、工单、评价、积分。
  自动收款渠道要填自己的商户凭据并联调后才能启用，
  没联调前不会假装能收款。
- **分站**：用户自助申请，选域名前缀和套餐，付款确认后
  自动开通，站名、SEO、后台账号自己设置。总部只能看
  脱敏统计，不能进分站后台乱改。
- **商家**：平台内入驻，自己的商品、订单、结算和提现，
  总部审核、定佣金、冻结恢复。
- **总部后台**：数据工作台、商品订单、财务账本与对账、
  采购供应商、仓库库存、内容广告、域名池、套餐订阅、
  插件配置、系统任务。左侧菜单各功能独立页面。
- **账号**：显示名字和头像自己改，五种语言、时区、
  通知偏好、改密码、双因素认证、Passkey。
- **开放能力**：API Key、Webhook、开发者应用、插件配置
  （Telegram、SMTP、Google/QQ/LLX ID 登录等，填了才启用）。

完整清单见 [网站全部功能清单](docs/网站全部功能清单.md)。

## 技术栈

- 前台与后台：Next.js + React + TypeScript
- API：Fastify + TypeScript
- 数据库：PostgreSQL（Prisma 迁移，行级安全做店铺隔离）
- 缓存与队列：Redis + BullMQ，独立 Worker 跑后台任务
- 共享合同：`packages/contracts`

## 本地开发

需要 Node.js 20+、npm 10+，以及本地 PostgreSQL 和 Redis
（`docker compose up -d postgres redis` 可以起）。

```bash
npm run install:wizard   # 生成 .env 配置
npm ci
npm run db:fresh-install # 建库与迁移
npm run bootstrap:main   # 创建主站与总部管理员
npm run build
```

开发模式分别启动：

```bash
npm run dev:api
npm run dev:worker
npm run dev:storefront   # http://localhost:3000
npm run dev:admin        # http://localhost:3100
```

验证：

```bash
npm run typecheck
npm test
npm run build
```

## 目录

```text
apps/
  api/          Fastify API、Prisma schema、迁移与测试
  storefront/   店铺前台
  admin/        管理后台（总部与分站共用，按权限和套餐出菜单）
  worker/       后台任务
packages/
  contracts/    支付、供应商等共享合同
scripts/        安装向导、建库、备份、打包等脚本
docs/           安装、域名、功能清单等文档
install.sh      一键安装脚本
```

## 说明

- 支付、邮件、短信、物流、第三方登录这些外部服务，
  都要填自己的凭据并实际联调后才算接通；系统里只有
  配置入口时，不代表已经能用。
- 密钥只存在服务器的 `.env` 里（权限 600），不要提交
  到代码仓库，也不要发给别人。
- 正式运营前建议先在测试服务器装一遍，确认域名、证书、
  支付和备份都正常，再切正式流量。

## 许可证

开源版附带 `LICENSE` 文件；自用版以实际约定为准。
