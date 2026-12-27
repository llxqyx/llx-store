# RLS 隔离回归报告（真实 PostgreSQL）

日期：2026-12-26（Asia/Shanghai）
范围：独立副本 `llx-store-next`；未连接、未修改生产。全部实测在
本机一次性隔离 PostgreSQL 集群完成，测后停止并删除数据目录。

## 环境

| 项目 | 实际值 |
|---|---|
| 数据库 | 真实 PostgreSQL 19.0（官方二进制），非模拟/WASM |
| 集群 | 两个一次性集群（127.0.0.1:55441 主回归、55442 升级/回滚演练），独立数据目录，非 root 用户运行，fsync=off 仅测试加速 |
| 安装方式 | `scripts/db-fresh-install.sh` 一键：前置检查 → db-init 预建 llx_app/llx_platform → 全部迁移（含 20261226040000）→ 重跑 db-init → 验证 |
| 运行时连接 | API 以 llx_app（connection_limit=1，验证连接池）+ llx_platform 双 Prisma client 运行，种子数据以迁移角色写入 |
| 结果 | RLS+FORCE 表 104 张；TenantDomain 无 RLS；llx_app 对 TenantDomain DELETE=false；StoreSubscription planCode 列 UPDATE=false、autoRenew=true |

## 主回归矩阵（84/84 通过）

SQL 级（llx_app / llx_platform 分别连接）与 API 级（Fastify inject，
真实双 client）合并计数，对应审计清单第 8 节 V1–V12：

| # | 场景 | 结果 |
|---|---|---|
| V1 | llx_app 无租户上下文查 A 类表 / INSERT | 0 行 / 被拒（42501） |
| V2 | 租户 A 查/改租户 B 的 A 类行；INSERT tenantId=B | 不可见 / UPDATE 0 行 / 被拒；API 跨租户启停 404、跨租户后台 403 |
| V3 | ApiKey 他店密钥（Host B + A 密钥） | 401，与无效密钥同文案；本店 200 且使用日志落库 |
| V4 | 追加式表（FinanceLedgerEntry）UPDATE/DELETE；Warehouse DELETE；StoreFavorite DELETE/UPDATE | 前三者权限拒绝；收藏 DELETE 放行、UPDATE 无授权 |
| V5 | 租户管理员 jobs 列表/重试/确认 | 只见本店死信/告警；平台 NULL 行与他店行重试/确认均 404；本店重试 200 |
| V6 | llx_platform 查/写 B 类表；llx_app 查 B 类他租户/他人行 | 平台放行（含 NULL 行写入、内部任务接口）；租户仅本行；平台 DELETE 无授权；平台读 A 类表（Warehouse）无授权被拒 |
| V7 | 店主改 autoRenew / 试图改 planCode / INSERT 订阅 | 前者成功；后两者被拒（列授权 + 策略） |
| V8 | 「我的店铺」多店订阅；上级下级统计；非成员视图 | 成员只见本人店铺订阅；下级脱敏统计 200（含审计）；非成员 0 行 |
| V9 | 用户查他人 PlatformSubscriptionOrder；幂等键回放 | 他人订单不可见；本人回放 200 replayed；他人同键不泄露（403/409 通用文案） |
| V10 | 确认付款 RENEW 与 NEW 建店全流程 + 回放 | 周期延长、回放 alreadyConfirmed 且周期不变；新店租户/OWNER 成员/域名/订阅齐全，回放不重复建店；单平台事务原子 |
| V11 | Host 解析、域名 C 类 | Host A/B 分别解析；Host 优先于开发 slug 头（防伪造切换）；llx_app DELETE TenantDomain 被拒 |
| V12 | 既有 RLS 表（Product）+ 全量自动化测试 | 无上下文 0 行、本租户可见；API 全量 35 文件/204 用例通过，类型检查通过 |

附加场景（均通过）：

- 连接池：llx_app connection_limit=1，租户 A 事务后无上下文查询
  仍 0 行，切租户 B 只见 B 行（事务级 GUC 不残留、不串户）；
- Header：开发 slug 头解析、Host+slug 冲突以 Host 为准；
- 财务：账本创建、经营中心汇总、采购单、供应商付款、对账、
  财务月报；
- 库存：库存调整、调拨申请/审批（修复 reference 唯一冲突后
  库存守恒）、盘点应用；
- Webhook：本地接收端重投 DELIVERED，状态回写在租户事务内；
- 平台边界：TenantMember 无租户上下文平台读 0 行、跨租户写入
  被拒；User 仅 id/email 列可读，passwordHash 列被拒；
- 商业：申请开店、续费订单、到期扫描、平台总览、提醒列表、
  我的订阅订单仅本人。

## 全新安装与升级/回滚演练

| 场景 | 结果 |
|---|---|
| 一键全新安装（空库） | 成功；104 表 RLS+FORCE；输出不含密码（set_config 打印已修复） |
| 一键脚本负向：缺变量 / 双密码相同 / 生产主机 / 运行时用户名错误 | 均在连接数据库前提前拒绝；生产主机命中拒绝名单且无覆盖开关，未发起连接 |
| 旧命令兼容：db-init 未传 llx_platform_password | 警告跳过平台角色，llx_app 照常创建 |
| 无 llx_platform 时迁移 | 迁移成功，A/B 租户策略生效（104 表），平台策略 0 条（失败关闭） |
| 补传平台密码重跑 db-init | 创建 llx_platform，补齐 8 条平台策略与最小授权，平台可读 B 类表 |
| 重复 migrate deploy | No pending migrations，不重跑 |
| 回滚脚本 | RLS+FORCE 表 104 → 65（仅既有表保留） |
| 手工重演 RLS 迁移 SQL + db-init | 恢复 104 表，TenantDomain DELETE 仍为 false（幂等） |

## 局限

- PostgreSQL 19.0 为隔离测试版本，与生产版本可能不同；正式采用前
  应在与生产同版本的隔离库复演一键安装与本矩阵。
- API 级回归用 Fastify inject + 本地 Webhook 接收端，不证明真实
  支付渠道、SMTP、对象存储等外部联调（仍见未完成事项清单）。
- 种子数据为隔离测试构造的双租户场景，不含生产数据形态；
  生产备份隔离复演仍未做，上线门禁不变。
