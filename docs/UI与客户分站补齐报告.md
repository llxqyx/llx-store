# UI 与客户分站补齐报告

日期：2026-12-26。范围：独立副本 `~/workspace/llx-store-next`，未连接、未修改、未部署生产；未改支付/EXE 相关文件。

## 核对结论（补齐前缺口）

后台深蓝侧栏、顶栏搜索/通知/管理员、数据卡、销售趋势、财务概览已存在；缺口为：

1. 「分店经营排行」只有当前店销售额，其余分店显示“暂无跨店经营数据”，不是真实排行；名称与参考图不一致（分店数量/订单状态）。
2. 「新增用户」是统计周期口径，不是今日；「今日订单」只算已支付；趋势按 UTC 日期，与店铺时区（Asia/Shanghai）不一致。
3. 「最新动态」无时间；工作台接口失败被静默吞掉，只显示空数据，无错误与重试。
4. 客户个人中心同时有「我的分站」与旧「申请分店」两个入口，旧入口走另一套申请接口，重复且易混淆。
5. 申请页域名前缀只能提交后才知道是否被占用；已开通分站没有「进入分站后台」与续费入口。

## 本次补齐

### 后台数据工作台（真实 API + 空状态）

- `GET /v1/admin/analytics` 扩展（向后兼容，只加字段）：
  - `summary.today`：按店铺时区当日口径的今日订单（全部）、已支付单数、今日销售额、今日新增用户；趋势日期同步改店铺时区。
  - `branchRanking` / `branchCount` / `branchScope` / `branchTruncated`：真实跨店聚合排行（销售额降序、已支付单数次序），只回店铺名/标识/单数/销售额脱敏聚合；逐店在该店 RLS 上下文内聚合，不取客户与订单明细。可见范围：平台管理员=全部正常分站，本店 OWNER/ADMIN=本店+下级，其他角色=仅本店；超过 200 个分站时排行只统计前 200 并明确标注。
  - `recentActivity`：最近 8 条订单动态（订单号、邮箱、金额、状态、时间）。
- 前台工作台：标题「数据工作台」；四卡为今日订单/今日销售额/今日新增用户/分站数（标注范围）；「订单分布」环图、「分站排行」真实排行、「财务概览」、「最新动态」（带时间）；无数据时各面板有明确空状态文案；接口失败显示错误横幅+重试按钮，不再静默当空数据。
- 侧栏品牌副标题按身份显示：平台管理员「总部管理中心」，分站店主「分站管理后台」；深蓝侧栏与手机抽屉保持原有实现。
- 后台支持 `?tenant=<slug>` 进入指定分站（校验 slug 格式后写入本机选择），供客户前台「进入分站后台」跳转。

### 客户前台我的分站

- 删除重复旧「申请分店」入口及其表单/接口调用；旧链接 `?tab=store` 自动落到「我的分站」。
- 新增 `GET /v1/commercial/prefix-availability?prefix=`（登录后、30 次/分钟限流）：与提交申请相同的保留词/占用/预留判定，只回可用与否和原因，不泄露占用者信息。申请页输入前缀时防抖实时检查，显示「xxx.llxqy.icu 可以使用」或不可用原因；检查中/不可用时禁用提交。
- 已开通分站新增「进入分站后台」（`NEXT_PUBLIC_ADMIN_URL` 配置，默认同域 `/admin`，`.env.example` 已注明）与「续费」（店主/管理员可见，复用现有订阅订单接口生成续费付款订单并显示付款信息；付款确认仍走总部确认流程，未虚构在线支付渠道）。
- 申请表单、费用明细、付款信息、申请记录（编号/时间/状态/付款/套餐/域名/开通/到期、可取消待付款）、已开通分站（套餐/订阅/到期/邀请码）沿用既有完整实现，本次在隔离环境逐项验证。

## 隔离验证（本地，非生产）

- 本机临时 PostgreSQL（127.0.0.1:55433，数据目录 /tmp）全新安装：db-init 预建角色 → 全部迁移 → 重跑 db-init 收敛 → 角色/RLS 验证通过；seed 后以测试账号走真实流程：客户注册→前缀检查（保留词 demo/admin 不可用、可用前缀返回可用）→提交两条分站申请→总部确认一单开通分站→另一条保持待付款；另注入 3 个分站各 10 条订单验证趋势/分布/排行。
- 本地启动 API（4400）+ 前台（3300）+ 后台（3310），测试账号登录截图（`docs/screenshots/`，均为登录后真实数据；左下角 N 为 Next 开发模式指示器，正式构建无此标记）：
  - `hq-dashboard-desktop.png` 总部桌面：深蓝侧栏、今日订单 1、今日新增用户 2、分站数 4、销售趋势、订单分布、分站排行（4 站真实金额）、财务概览、最新动态。
  - `hq-dashboard-mobile.png` 总部手机（390px）：抽屉菜单按钮、双列数据卡、单列面板，无横向溢出。
  - `hq-commercial-center-desktop.png` 商业中心（总部）：订阅收入、开店申请查看（待付款可确认收款）、套餐管理、订阅管理、订阅订单、下级统计。
  - `branch-dashboard-desktop.png` 分站后台（客户店主）：副标题「分站管理后台」，排行仅本店及下级（1 站），不泄露他站数据。
  - `customer-account-desktop.png` 客户个人中心：菜单首项「我的分站」，无重复旧申请入口。
  - `customer-apply-store-desktop.png` 申请页：填写前缀后实时显示可用域名。
  - `customer-applications-desktop.png` 申请记录：付款信息+待付款申请记录明细。
  - `customer-my-stores-desktop.png` 已开通分站：套餐/到期/邀请码与进入后台、续费操作区。
- 测试：`apps/api` 内运行 analytics + commercial + three-interface-permissions 共 3 文件 36 项全部通过（新增时区口径与排行排序 4 项）；全量 `npm run typecheck`（contracts/db-role-gate/api/worker/storefront/admin）通过。

## 改动文件

- `apps/api/src/analytics-service.ts`、`apps/api/src/routes/analytics.ts`、`apps/api/src/routes/commercial-center.ts`（仅新增前缀可用性接口，未改支付确认逻辑）
- `apps/api/test/analytics.test.ts`
- `apps/admin/app/components/admin-console.tsx`
- `apps/storefront/app/account/page.tsx`、`apps/storefront/app/account/my-stores-section.tsx`、`apps/storefront/app/globals.css`
- `.env.example`（新增 `NEXT_PUBLIC_ADMIN_URL` 说明）、`docs/screenshots/*.png`（上列 8 张）、本报告

## 限制与说明

- 排行逐店聚合，上限 200 个分站；分站数继续增长时应改预聚合/缓存，本次已在界面标注截断。
- 续费/申请付款仍为“生成订单+总部确认收款”，真实在线支付渠道未接入（与既有限制一致）。
- 截图中的店铺/订单为隔离测试数据（seed 演示店+测试分站），不是生产数据；测试账号与临时库仅在本机 /tmp，验证后已停止服务。
