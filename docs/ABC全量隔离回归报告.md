# A/B/C 全量隔离回归报告（一次性隔离 PostgreSQL）

日期：2026-12-26（Asia/Shanghai）
范围：独立副本 `~/workspace/llx-store-next`。**未连接、未修改生产**：
全部实测在本机一次性隔离集群完成（127.0.0.1 高端口、独立数据目录、
非 root 用户运行、fsync=off 仅测试加速），测后停止集群并删除数据目录
与全部测试产物。安装/升级/回滚部分见 `docs/安装升级回滚报告.md`。

## 1. 环境与实际命令

| 项目 | 实际值 |
|---|---|
| PostgreSQL | 16.4（隔离二进制），psql 16.16；非模拟/WASM |
| 集群 | 55471 主回归（llx_fresh）；55472 升级/回滚；55473 失败/兼容 |
| 安装 | `bash scripts/db-fresh-install.sh`（db-init 预建 llx_app/llx_platform → 41 个迁移 → 重跑 db-init → 验证），约 5 秒 |
| 运行时连接 | API 以 llx_app（`connection_limit=1`，验证连接池）+ llx_platform 双 Prisma client 运行（Fastify inject）；种子以超级用户写入隔离库 |
| 静态守卫 | `node scripts/check-rls-access.mjs` 通过：A 类 34 + B 类 5 无裸访问，105 个含 tenantId 模型全部分类 |
| 自动化测试 | `npm test`：36 文件 / 213 用例全部通过；`npm run typecheck`（5 个 workspace）通过 |
| 结果总览 | 表 123 张；含 tenantId 表 105 张；RLS+FORCE 104 张；策略 115 条；唯一无 RLS 的 tenantId 表为 C 类 TenantDomain |

## 2. 结果计数（实际执行，非引用旧报告）

| 矩阵 | 通过/总数 | 说明 |
|---|---|---|
| SQL 级矩阵 | **639/639** | 含 68 项双租户种子断言；隔离断言 571 项 |
| API 级矩阵（Fastify inject + 真实双 client） | **88/88** | Host/Header、跨租户、平台越权、订阅原子幂等、域名转移等 |
| 安装/升级/回滚矩阵 | 35/36 | 1 项为真实发现（见安装报告 §5：Prisma 不检出已应用迁移校验和篡改） |
| API 启动门禁矩阵 | **17/17** | 配置门禁、角色门禁、真实 server 子进程 |
| 仓库自动化测试 | 213/213 | 36 文件；另 typecheck 通过 |

## 3. A 类 34 表：逐表全量（每表双租户种子行）

34 张 A 类表逐表执行（不是抽样），每表 11 项行为断言 + 3 项目录断言：

| 场景（llx_app） | 结果（34/34 表一致） |
|---|---|
| 无上下文 SELECT | 0 行 |
| 无上下文 INSERT（显式行） | 42501 拒绝 |
| 上下文=租户 A 时 SELECT | 仅 A 行（1 行） |
| 跨租户 UPDATE（改 B 行） | 有 UPDATE 授权的 24 表为 0 行；追加式/无更新路径 9 表 + StoreFavorite 为 42501 |
| 本租户 UPDATE | 24 表成功 1 行；10 表按授权拒绝（FinanceLedgerEntry/ApiUsageLog/SupplierPayment/AutomationLog/SecurityEvent/OrganizationUnit/SupplierReview/CustomerFollowUp/SupplierQuote/StoreFavorite） |
| UPDATE 把 tenantId 改到 B | 34/34 42501（WITH CHECK） |
| 跨租户 DELETE | StoreFavorite 为 0 行；其余 33 表 42501 |
| 本租户 DELETE | 仅 StoreFavorite 成功；其余 33 表 42501 |
| 本租户 INSERT（变异唯一列的克隆行） | 34/34 成功 |
| 跨租户 INSERT（tenantId=B） | 34/34 42501 |
| 目录：RLS+FORCE、租户策略（USING+WITH CHECK 均含 current_tenant_id）、llx_app 授权口径、llx_platform 无 SELECT | 34/34 符合分类口径 |

附加：空字符串 GUC、不存在租户 GUC 均 0 行；历史 RLS 表 Product
无上下文 0 行、上下文 A 仅 A 行。

**已知边界（实测确认，非缺陷掩盖）**：llx_app 可自行
`set_config('app.current_tenant_id','tenant-b')` 后读到 B 行——GUC
不是权限边界，防漏写过滤与误操作，不防应用层被攻陷；平台路径靠
独立数据库角色区分，租户路径借用平台 client 靠静态扫描白名单 +
代码评审守住。

## 4. B 类 5 表

| 表 | 租户/用户侧（llx_app） | 平台侧（llx_platform） |
|---|---|---|
| JobDeadLetter / JobAlert | 无上下文 0 行；上下文 A 仅本店行，平台 NULL 行与 B 行不可见；跨/NULL UPDATE 0 行；INSERT NULL 或跨租户被拒；DELETE 42501 | 全行含 NULL 可见；可 INSERT NULL 行、UPDATE NULL 行；DELETE 42501 |
| StoreSubscription | 无上下文 0 行；上下文 A 仅本店；autoRenew 列 UPDATE 成功；planCode UPDATE 42501（列授权）；跨店 autoRenew 0 行；INSERT/DELETE 42501；成员视图：user-b（B、C 两店成员）只见 sub-b+sub-c，非成员 0 行 | 全行可见 |
| PlatformSubscriptionOrder | 无上下文 0 行；用户上下文仅本人订单；跨用户 UPDATE 0 行；为他人 INSERT 被拒、本人 INSERT 成功；DELETE 42501 | 全行可见；INSERT 无授权 42501（订单只能由用户创建） |
| SubscriptionReminder | 上下文 A 仅本店；INSERT/UPDATE 42501（只读） | 全行可见 |

平台越权（SQL 级）：llx_platform 读 Warehouse/Product/
FinanceLedgerEntry/ApiKey/Order 均 42501；User 仅 id/email 列可读，
表级 SELECT 与 passwordHash 列均 42501；TenantMember 无上下文
0 行、上下文 A 仅 A 行、跨租户 INSERT 被拒（窄策略）。
llx_app 越权：读 _prisma_migrations、CREATE TABLE、TRUNCATE、
DISABLE RLS、SET ROLE llx_platform 均被拒；llx_platform
SET ROLE llx_app 同样被拒。

## 5. C 类 TenantDomain

- 无 RLS（目录实测），llx_app 无上下文可读全部域名行——Host 解析
  在租户上下文之前，按设计如此；替代控制为应用层归属判定。
- llx_app 与 llx_platform 的 DELETE 均 42501。
- **残余风险（实测）**：llx_app 在 SQL 级可直接 UPDATE
  TenantDomain.tenantId（转移改写靠应用层流程守住，数据库不拦）。
  API 级转移流程见 §7；若将来拆 llx_resolver 只读解析角色，
  应把 TenantDomain 重分类为 B 类。
- StoreApplication 同样无 RLS（不在 40 表范围内）：用户所有权靠
  应用层 userId 过滤，API 级取消他人申请返回 404（见 §7）。

## 6. 连接池、事务回滚（SQL 级）

- 单连接池（max=1）：租户 A 事务 → 下一无上下文事务 0 行 →
  租户 B 事务仅 B 行；用户事务后下一事务订单 0 行。事务级 GUC
  （is_local=true）不残留、不串户。
- 对照实测：若误用会话级 `set_config(...,false)`，同一池连接会
  残留租户上下文——代码三助手均用事务级，禁止改会话级。
- 并发双事务（A/B 两连接同时打开）各自只见本租户行。
- 事务内 INSERT 后回滚、事务内抛错回滚：行均不存在，异常正常传播。

## 7. API 级矩阵（88 项，全部通过）

- **Host/Header**：Host A/B 分别只见本店商品；未知 Host、IP Host、
  冻结域名 Host 均 404；Host 优先于开发 slug 头（防伪造切换）；
  开发 slug 头仅在开关开启时解析、关闭时 404；未信任代理时
  X-Forwarded-Host 被忽略；Host 大写+端口正常解析；公开内容接口
  只返回本店内容页/广告。单连接池下 A/B/A 顺序请求不串户。
- **认证/CSRF**：无令牌、坏令牌 401；Cookie 写请求缺 CSRF 头 403。
- **跨租户 CRUD**：A 店管理员总览只见 A 的仓库/密钥（且不回显
  keyHash）；A 店主进 B 后台 403；启停 B 仓库 404、本店 200；
  审核 B 商家申请 404；A 创建仓库只出现在 A 总览。
- **平台越权**：平台管理员进租户后台 403；租户用户调用平台
  总览/确认付款/冻结/改套餐/到期扫描均 403；SUPPORT 平台角色
  可读总览、确认付款写操作 403。
- **jobs**：A 管理员只见本店死信/告警（无 B、无 NULL 平台行）；
  重试 B/NULL 死信、确认 B 告警均 404；本店重试/确认 200。
- **开放 API Key**：A 密钥+Host A 200 且使用日志落本店；
  A 密钥+Host B 401 且与无效密钥响应体完全一致；无密钥 401；
  权限范围不足 403。
- **用户所有权**：我的店铺 user-b 只见 B、C 两店，普通用户为空；
  我的订阅订单仅本人；跨店改 autoRenew 403、本店 200；上级看
  下级脱敏统计 200（含审计落库、无邮箱/密钥字段），下级店主
  反看上级 403。
- **订阅原子与幂等**：
  - 续费订单同幂等键回放返回同一订单；他人同键通用 409 不泄露
    订单 id；为跨店建续费单 403；3 并发同键建单只落 1 行
    （1 个 201，其余 200/409）。
  - 确认付款 2 并发均 200，周期只延长约 30 天一次；回放
    alreadyConfirmed 且周期不变。
  - 原子性故障注入：确认时 providerTradeId 与已付订单重复，
    在订阅已更新后失败——整事务回滚，周期不变、订单仍 PENDING。
  - NEW 建店：申请同键回放同一申请；取消他人申请 404；2 并发
    确认只建 1 个租户，OWNER 成员/系统域名/订阅/品牌齐全，
    新店 Host 可解析；回放 alreadyConfirmed 不重复建店。
- **域名转移（C 类）**：跨店读域名 403、平台 SUPPORT 可读且不
  回显令牌哈希；跨店冻结 403、SUPPORT 冻结 403；非属主发起
  转移 403、转给自己 400、属主发起 200 PENDING；目标租户与
  SUPPORT 审核均 403（仅平台管理员）；平台批准后 tenantId=B、
  PENDING_DNS/PENDING、非主域名、SEO/跳转清空、响应含 TXT
  指令且无令牌哈希、DomainEvent 落库、原 Host 不再解析 404；
  重复审核 400。

## 8. 局限与未覆盖

- PostgreSQL 16.4 为隔离测试版本；正式采用前应在与生产同版本的
  隔离库复演本矩阵与一键安装。
- API 级用 Fastify inject + 隔离 Redis，不证明真实支付渠道、
  SMTP、对象存储、DNS/证书等外部联调（仍见未完成事项清单）；
  订阅确认是平台人工确认语义，不虚构渠道回调。
- 种子为构造的双租户/三租户场景，不含生产数据形态；生产备份
  隔离复演未做，上线门禁不变。
- 本报告不构成生产就绪结论；部署仍须用户明确批准。
