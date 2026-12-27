-- LLX Store PostgreSQL 运行时角色示例。
-- 必须由数据库管理员在隔离环境中审查后执行，并替换密码。
-- 迁移与种子数据使用数据库所有者连接；API 运行时使用 llx_app。
-- llx_app 不是超级用户、不拥有表、没有 BYPASSRLS，因此受 RLS 约束。

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'llx_app') THEN
    CREATE ROLE llx_app
      LOGIN
      PASSWORD 'replace-with-a-strong-runtime-password'
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOREPLICATION
      NOBYPASSRLS;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO llx_app;

-- 平台管理接口需要创建和更新租户/域名，但不授予删除权限。
-- 后续拆分平台服务时，应把写权限从店铺 API 运行时角色中移出。
GRANT SELECT, INSERT, UPDATE ON TABLE "Tenant", "TenantDomain" TO llx_app;

-- 域名管理中心：策略为平台单例（不授予 DELETE）；事件为追加式审计（只写不改）。
GRANT SELECT, INSERT, UPDATE ON TABLE "DomainPolicy" TO llx_app;
-- 可选域名后缀列表：后台增删启停（API 平台权限校验），故需 DELETE，仅限本表。
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "SystemDomainSuffix" TO llx_app;
GRANT SELECT, INSERT ON TABLE "DomainEvent" TO llx_app;

-- 全局身份表不属于单个租户；访问必须由 API 的会话与权限校验保护。
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  "User",
  "UserIdentity",
  "Session",
  "AuthToken",
  "PlatformAdmin",
  "PlatformAuditLog"
TO llx_app;

-- 租户业务表由 RLS 进一步限制到 app.current_tenant_id。
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  "TenantMember",
  "TenantCustomer",
  "TenantSetting",
  "Category",
  "Product",
  "ProductImage",
  "ProductVariant",
  "Coupon",
  "Cart",
  "CartItem",
  "CustomerAddress",
  "Order",
  "OrderItem",
  "Payment",
  "PaymentProviderConfig",
  "Refund",
  "PaymentLog",
  "WebhookEvent",
  "OrderEvent",
  "CardKey",
  "DigitalAsset",
  "FulfillmentTask",
  "Delivery",
  "Shipment",
  "Supplier",
  "SupplierProduct",
  "SupplierOrder",
  "MembershipPlan",
  "Membership",
  "Entitlement",
  "Plugin",
  "PluginLog",
  "Notification",
  "TenantBrand",
  "CentralCatalogProduct",
  "ResellerListing",
  "ResellerOrder",
  "SettlementEntry",
  "WithdrawalRequest",
  "JobDeadLetter",
  "JobAlert",
  "PasskeyCredential",
  "WebAuthnChallenge",
  "StorageAsset",
  "TenantCommerceSettings",
  "ShippingRule",
  "InvoiceRequest",
  "RefundClawback",
  "SupportTicket",
  "SupportTicketMessage",
  "AfterSalesRequest",
  "ProductReview",
  "Favorite",
  "PointAccount",
  "PointEntry",
  "ExchangeRate",
  "ProductTranslation",
  "CategoryTranslation",
  "MarketingCampaign",
  "GroupBuy",
  "GroupBuyMember",
  "Bargain",
  "BargainHelp",
  "Lottery",
  "LotteryPrize",
  "LotteryDraw",
  "UserMfaRecoveryCode",
  "AuditLog",
  "OutboxEvent",
  "InventoryLedger"
TO llx_app;

-- 认证加固：TOTP 核销只写不改（清理需 DELETE）；审计归档需计数累加。
GRANT SELECT, INSERT, DELETE ON TABLE "MfaTotpUse" TO llx_app;
GRANT SELECT, INSERT, UPDATE ON TABLE "AuthAuditArchive" TO llx_app;

-- 后续迁移新增表时，必须显式评估并授予最小权限；不要使用
-- GRANT ALL ON ALL TABLES 作为生产默认配置。
