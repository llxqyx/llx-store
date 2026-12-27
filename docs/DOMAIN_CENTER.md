# 分店域名管理中心（后端）

独立副本实现，未部署。管理界面不在本次范围。

## 系统二级域名（默认后缀 example.com）

- 平台系统域名后缀**配置化**，优先级：域名策略表 `DomainPolicy.systemDomainSuffix`
  > 环境变量 `DOMAIN_SYSTEM_SUFFIX` > 默认值 **`example.com`**。
- 分店申请时用户自己填写二级域名**前缀** `label`，例如填 `abc` 分配 `abc.example.com`；
  不填则用店铺 slug。前缀校验：2–63 位小写字母/数字/连字符、保留词（含策略自定义
  `reservedWords`）、全平台唯一（占用时返回 409 并给出 `abc-2.example.com` 类建议）。
- 系统域名分配后直接 `ACTIVE + VERIFIED`，无需 TXT 验证；可设为主域名。
- **本实现只写数据库记录，不改动任何生产 DNS。** `*.example.com` 的泛解析/证书
  需总部另行在 DNS 与反向代理侧配置后，分配的域名才能真正访问。

## 域名类型与状态

- 类型：`SYSTEM_SUBDOMAIN`（系统分配）、`CUSTOM`（自有域名）、`EXTERNAL`（外部接入）。
- 状态：`PENDING_REVIEW` → `PENDING_DNS` → `ACTIVE`，另有 `FROZEN` / `UNBOUND` /
  `REJECTED` / `EXPIRED`；验证状态 `UNVERIFIED/PENDING/VERIFIED/FAILED/EXPIRED` 独立记录。
- Host 解析（`tenant.ts`）要求：域名 `ACTIVE` + 验证 `VERIFIED` + 未过期 + 租户 `ACTIVE`。
- 验证令牌只存 SHA-256 哈希（`verificationTokenHash`），明文仅在签发响应出现一次；
  旧列 `verificationToken` 已停用，迁移时清空存量明文。

## 接口（前缀 /v1/domain-center）

权限：分店成员 `settings.manage` 只能管理本店；总部平台管理员可跨店
（`scope=platform` 或指定 `tenantId`），审核/冻结/策略/转移审核仅总部。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/summary?scope=tenant\|platform&tenantId=` | 计数汇总、异常 Top、策略与 CNAME 配置状态 |
| GET | `/?q=&domainStatus=&domainType=&verificationStatus=&sslStatus=&isPrimary=&page=&pageSize=` | 搜索筛选列表 |
| GET | `/stats` | 异常统计（SSL/DNS/待处理超时/无主域名等），平台含 byTenant |
| GET | `/:id` | 详情 + SEO + 跳转信息 + 最近事件 |
| POST | `/allocate-system` `{label?, tenantId?, makePrimary?}` | 申请系统二级域名（填前缀） |
| POST | `/request` `{domainType, label? \| hostname, tenantId?, expiresAt?}` | 申请域名；`SYSTEM_SUBDOMAIN` 填 `label`，其余填完整 `hostname`，返回一次性 TXT 令牌 |
| POST | `/:id/verify` | 真实 DNS TXT 查询 `_llx-store.<hostname>`，按哈希校验 |
| POST | `/:id/reissue-token` | 重新签发 TXT 令牌（旧令牌失效） |
| POST | `/:id/check-dns` | 真实 CNAME 查询；`DOMAIN_CNAME_TARGET` 未配置时明确返回 `NOT_CONFIGURED`，不虚构判定 |
| POST | `/:id/check-ssl` | 真实 TLS 连接检测证书并记录；**不签发/不续期证书** |
| PATCH | `/:id/primary` | 设为主域名（同店旧主自动取消；数据库部分唯一索引兜底） |
| POST | `/:id/freeze` / `/:id/unfreeze` | 总部冻结/解冻（冻结主域名自动提升备选） |
| POST | `/:id/unbind` `{force?}` | 解绑；唯一主域名需总部 `force` |
| POST | `/:id/review` `{decision, note?}` | 总部审核待审域名 |
| POST | `/:id/transfer-request` / `/:id/transfer-cancel` | 发起/取消转移（系统域名不可转移） |
| POST | `/:id/transfer-review` | 总部审核转移；通过后清 SEO/跳转并要求新店重新 TXT 验证 |
| GET/PUT | `/policy` | 总部读取/更新域名策略（后缀、开关、配额、保留词、预警天数） |
| POST | `/bulk` `{action, ids, reason?, force?}` | 批量冻结/解冻/解绑/DNS 检查/SSL 检查，逐条返回结果 |
| PUT | `/:id/seo` | 本域名 SEO（标题/描述/关键词/favicon/分享图/404 文案），按域名隔离 |
| PATCH | `/:id/redirect` | 旧域名跳转到本店可用域名（301/302/307/308，禁跨店/自跳） |

旧接口 `POST /v1/admin/domains`、`POST /v1/admin/domains/:domainId/verify` 保留兼容，
已改为哈希令牌且不再覆盖其他租户域名；新功能请用域名中心。

## 配置

```dotenv
# 系统二级域名后缀，默认 example.com
# DOMAIN_SYSTEM_SUFFIX=example.com
# 自定义/外部域名 CNAME 应指向的平台接入域名；未配置时 check-dns 返回未配置
# DOMAIN_CNAME_TARGET=ingress.example.com
```

## 数据与迁移

迁移 `20261225018000_domain_center`：新增枚举/列/表（`DomainPolicy` 单例、
`DomainEvent` 追加式审计），回填存量域名状态与主域名，每租户至多一个主域名的
部分唯一索引，`DomainEvent` 租户 RLS，运行时角色最小授权。
`TenantDomain` 维持无 RLS（Host 解析需要在租户上下文前按 hostname 查询）。
