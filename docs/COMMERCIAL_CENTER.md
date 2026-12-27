# 商业模式中心（Commercial Center）

套餐、申请开店、平台订阅订单、续费/升级/降级、到期扫描、下级只读脱敏统计与总部总览。
实现：`apps/api/src/commercial-service.ts`（纯逻辑）+ `apps/api/src/routes/commercial-center.ts`（API），
迁移 `20261225019000_commercial_center`。未部署；上线前需执行迁移并 `prisma generate`。

## 套餐（seed 建议价，待总部确认）

| code | 月价（分） | 年价（分） | priceStatus |
| --- | --- | --- | --- |
| basic | 2900 | 29000 | PENDING_CONFIRMATION |
| pro | 6900 | 69000 | PENDING_CONFIRMATION |
| enterprise | 19900 | 199000 | PENDING_CONFIRMATION |

总部确认/改价：`PUT /v1/commercial/platform/plans/:code`（可改价格、features 功能矩阵、active，
确认后置 `priceStatus=CONFIRMED`）。公开读取：`GET /v1/commercial/plans`。

## 开店与订阅流程

1. 登录用户 `POST /v1/commercial/applications`（需 Idempotency-Key）：店名、前缀（3-32 位，
   保留词拒绝）、简介、头像、套餐、周期、可选上级邀请码。前缀生成系统二级域名
   `prefix.<systemDomainSuffix>` 并以 `StoreApplication.hostname` 唯一预留 72 小时，
   同时生成 NEW 平台订阅订单。
2. 总部确认收款：`POST /v1/commercial/platform/subscription-orders/:id/confirm-payment`
   （仅平台管理员 `platform.tenants.manage`）。**未接入任何虚构支付渠道**；
   `provider` 默认 `MANUAL_PLATFORM_CONFIRMATION`，仅记录人工确认或未来真实渠道标识。
   确认幂等：重复确认回放 `alreadyConfirmed=true`，不重复建店。事务内创建
   Tenant(ACTIVE，含层级路径/深度/邀请码)、TenantMember(OWNER)、TenantBrand、
   TenantDomain(SYSTEM_SUBDOMAIN/VERIFIED/ACTIVE/primary)、StoreSubscription。
3. 续费/升级：`POST /v1/commercial/subscription-orders`（type=RENEW/UPGRADE，本店
   OWNER/ADMIN）。升级只补剩余天数日价差、周期结束日不变；续费未到期顺延、已过期从付款起算。
   降级：`POST /v1/commercial/my/stores/:tenantId/downgrade` 排期下周期生效、不退差价，可取消排期。
4. 到期扫描：`POST /v1/commercial/platform/subscriptions/scan`（总部）。过期申请释放预留，
   生成到期前 7/3/1 天、宽限开始、暂停提醒记录（PENDING，待通知渠道接入后发送），
   到期进入 7 天宽限（GRACE），超宽限订阅与店铺暂停（SUSPENDED），应用到期降级排期。
   续费确认恢复因到期暂停的店铺；总部手动冻结不被续费擅自解冻。

## 我的店铺与下级统计

- `GET /v1/commercial/my/applications`、`GET /v1/commercial/my/stores`（成员关系、角色、
  主域名、订阅、店主/管理员可见本店邀请码与 `access` 切换判定）。
  待开通（PENDING）/已停用（SUSPENDED）店铺不可切换进入经营后台，界面明确
  提示待开通/已停用并保留只读查看订阅，总部在「平台管理 · 店铺管理」审核
  开通、拒绝或重新开通；切换前前端必须调用
  `GET /v1/admin/store-switch-check?slug=` 经服务端校验，校验不过不切换。
  `GET /v1/commercial/my/subscription-orders`。
- `GET /v1/commercial/my/stores/:tenantId/subtree-stats`：上级店主/管理员只读查看直接+间接
  下级的脱敏聚合（商品数、已付订单数、营收、成员数、套餐），每次访问写审计。
  **上级对下级没有任何写接口**；响应不含客户、邮箱、订单明细等敏感字段。

## 总部接口

`GET /v1/commercial/platform/overview|subscriptions|applications|subscription-orders|revenue|tree|reminders`，
`POST /v1/commercial/platform/tenants/:tenantId/freeze|restore`（超宽限恢复需先续费或 force），
`POST /v1/commercial/platform/subscription-orders/:id/refund`（人工登记退款，累计不超过实付）。

## 已知边界

- 无真实支付渠道与自动扣款：`autoRenew` 仅为意愿标记；提醒仅落库 PENDING，未发送。
- 平台级表无 RLS（同 DomainPolicy 先例），授权由 API 层校验；`TenantMember_self_read`
  策略仅允许本人 SELECT 自己的成员关系（事务内设置 `app.current_user_id`）。
- 存量店铺无订阅记录时可通过 RENEW 订单补建订阅；层级路径/邀请码由迁移回填。
