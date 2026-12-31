#!/usr/bin/env node
// RLS 静态扫描守卫（CI 与本地共用）：
// 1. A 类 34 + 扫码支付 A 类 3（迁移 20261226060000）+ 商家中心 A 类 4
//    （迁移 20261227010000）+ B 类 5 +
//    B-U 类 2（StoreApplication、UserAvatarAsset，用户所有权）模型
//    禁止裸 prisma.<model> 访问，必须经租户/用户事务（tx.）或登记在案
//    的平台 client（platformPrisma.）；
// 2. platformPrisma 只允许出现在登记文件、且只访问登记模型，
//    防止租户路径借用平台角色绕过 RLS；
// 3. jobs 租户路径禁止 OR tenantId:null（平台行不得暴露给店铺管理员）；
// 4. schema 中每个含 tenantId 的模型必须已分类：A/B/C 或历史迁移已
//    启用 RLS；新增未分类模型即失败，强制先做 RLS 分类再开发；
// 5. 前向迁移 20261226040000 必须包含 A 类逐表策略、B 类角色策略、
//    C 类 REVOKE DELETE；20261226050000 必须包含 StoreApplication
//    本人/平台策略与 inviteCode 列删除，schema 不得再有该列，
//    代码不得把邀请码明文写入申请行。
// 用法：node scripts/check-rls-access.mjs（失败 exit 1 并逐条打印）。
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "..");

export const A_MODELS = [
  "MerchantApplication", "ContentPage", "Advertisement", "FinanceLedgerEntry",
  "Warehouse", "ApiKey", "WebhookEndpoint", "UserMessage", "OrganizationUnit",
  "ProductBrand", "WarehouseStock", "InventoryMovement", "DeveloperApp",
  "ApiUsageLog", "WebhookDelivery", "PluginInstallation", "ReferralProfile",
  "BrowseHistory", "StoreFavorite", "FinanceApproval", "PurchaseOrder",
  "SupplierPayment", "SupplierReview", "AfterSalesCase", "FundAccount",
  "FundSplit", "CustomerFollowUp", "WarehouseZone", "InventoryBatch",
  "SupplierQuote", "AutomationRule", "AutomationLog", "SecurityEvent",
  "MerchantSubOrder",
];
// 扫码支付租户表：与 A 类同构的租户隔离策略，迁移 20261226060000 启用。
export const QR_MODELS = ["QrListenerDevice", "QrCallbackNonce", "QrCallbackEvent"];
// 商家中心租户表：与 A 类同构的租户隔离策略，迁移 20261227010000 启用。
// 商家隶属单个店铺租户（商家≠分站），工作台与管理员接口均经租户事务访问。
export const MERCHANT_MODELS = [
  "Merchant", "MerchantSettlement", "MerchantWithdrawal", "MerchantOrderNote",
];
// 域名监控租户表：与 A 类同构的租户隔离策略，迁移 20261227030000 启用。
// 接入现有 TenantDomain 域名中心；总部/上级/后台任务均逐租户经租户事务访问。
export const DOMAIN_MONITOR_MODELS = [
  "DomainMonitorConfig", "DomainMonitorCheck", "DomainMonitorAlert",
];
// 支付宝官方异步通知事件租户表：与 A 类同构的租户隔离策略，
// 迁移 20261228120000 启用；通知审计不物理删除（无 DELETE 授权）。
export const ALIPAY_MODELS = ["AlipayNotifyEvent"];
// LLX Pay 支付成功通知事件租户表：与 A 类同构的租户隔离策略，
// 迁移 20261228130000 启用；通知审计不物理删除（无 DELETE 授权）。
export const LLX_PAY_MODELS = ["LlxPayNotifyEvent"];
export const B_MODELS = [
  "JobDeadLetter", "JobAlert", "StoreSubscription",
  "PlatformSubscriptionOrder", "SubscriptionReminder",
];
export const C_MODELS = ["TenantDomain"];
// B-U：无 tenantId、以 userId 为所有权键的用户所有权 + 平台模型。
export const BU_MODELS = ["StoreApplication", "UserAvatarAsset"];
// 令牌读例外：UserAvatarAsset 本地直传/公开读取需先按 id 查行确定所有者
// 或 READY 状态（DB 侧 token_read SELECT 策略），仅限 storage 路由的
// 只读查询；写入仍必须经 withUserTransaction，裸写不在例外内。
export const TOKEN_READ_ALLOWLIST = {
  "apps/api/src/routes/storage.ts": ["userAvatarAsset"],
};

// 平台 client 登记：文件 -> 允许访问的模型（camelCase 访问器）。
export const PLATFORM_ALLOWLIST = {
  "apps/api/src/routes/commercial-center.ts": [
    "storeSubscription", "platformSubscriptionOrder", "subscriptionReminder",
    "tenant", "storeApplication", "storePlan",
  ],
  "apps/api/src/routes/jobs.ts": [],
  "apps/api/src/outbox-service.ts": ["jobDeadLetter", "jobAlert"],
  // 总部用户权限：跨店成员只读（迁移 20261227160000 的平台 SELECT 策略），
  // 入口先经 platform.users.read/manage 校验，成员写回走租户事务；
  // 积分跨店只读见迁移 20261227180000，StoreApplication 平台策略
  // 见迁移 20261226050000，均仅 SELECT 展示。
  // 店铺分类判定窄读商家 shopTenantId（迁移 20261231160000，仅一列 SELECT）。
  "apps/api/src/store-access.ts": ["merchant"],
  "apps/api/src/routes/platform-users.ts": [
    "tenantMember", "tenant", "pointAccount", "storeApplication",
  ],
};

const camel = (name) => name[0].toLowerCase() + name.slice(1);

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (path.endsWith(".ts")) out.push(path);
  }
  return out;
}

export function checkRlsAccess(base = root) {
  const errors = [];
  const guarded = [...A_MODELS, ...QR_MODELS, ...MERCHANT_MODELS, ...DOMAIN_MONITOR_MODELS, ...ALIPAY_MODELS, ...LLX_PAY_MODELS, ...B_MODELS, ...BU_MODELS].map(camel);
  const sourceFiles = [
    ...walk(join(base, "apps/api/src")),
    ...walk(join(base, "apps/worker/src")),
    join(base, "apps/api/prisma/seed.ts"),
  ];

  for (const file of sourceFiles) {
    const rel = relative(base, file);
    const text = readFileSync(file, "utf8");
    const lines = text.split("\n");
    lines.forEach((line, index) => {
      for (const model of guarded) {
        if (
          (TOKEN_READ_ALLOWLIST[rel] ?? []).includes(model)
          && new RegExp(`\\bprisma\\.${model}\\.(findUnique|findFirst)\\b`).test(line)
        ) continue;
        if (new RegExp(`\\bprisma\\.${model}\\b`).test(line)) {
          errors.push(
            `${rel}:${index + 1} 裸 prisma.${model} 访问：须改入租户/用户事务或登记的平台 client`,
          );
        }
      }
      const platformUse = line.match(/\bplatformPrisma\.(\w+)/);
      if (platformUse) {
        const allowed = PLATFORM_ALLOWLIST[rel];
        if (!allowed) {
          errors.push(`${rel}:${index + 1} 未登记文件使用 platformPrisma`);
        } else if (!allowed.includes(platformUse[1])) {
          errors.push(
            `${rel}:${index + 1} platformPrisma.${platformUse[1]} 不在登记清单内`,
          );
        }
      }
      if (rel === "apps/api/src/routes/jobs.ts" && !line.trim().startsWith("//")
          && /tenantId:\s*null/.test(line)) {
        errors.push(`${rel}:${index + 1} jobs 租户路径禁止 tenantId:null 平台行暴露`);
      }
      // 邀请码明文不得写入申请行：只存 parentTenantId。
      // （按邀请码查 Tenant 的只读校验 where 不在此列。）
      if (/inviteCode:\s*body\.inviteCode\?\./.test(line)
          || (/inviteCode:\s*body\.inviteCode/.test(line) && !/findUnique|where/.test(line))) {
        errors.push(`${rel}:${index + 1} 禁止把邀请码明文写入 StoreApplication，只存 parentTenantId`);
      }
    });
    // center 类路由禁止裸 $transaction（未设 GUC 的事务在 RLS 下失败关闭，
    // 且容易漏设租户上下文）；事务必须经 db.ts 的三个助手。
    if (/routes\/(business-center|merchant-center|next-center|operations-center|enterprise-center|commercial-center|jobs)\.ts$/.test(rel)
        && /\bprisma\.\$transaction\b/.test(text)) {
      errors.push(`${rel} 存在裸 prisma.$transaction：须改用 withTenant/User/PlatformTransaction`);
    }
  }

  // 分类完整性：schema 含 tenantId 模型 ⊆ A ∪ B ∪ C ∪ 历史已启用 RLS。
  const schema = readFileSync(join(base, "apps/api/prisma/schema.prisma"), "utf8");
  const tenantModels = [];
  for (const match of schema.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)) {
    if (/^\s+tenantId\s/m.test(match[2])) tenantModels.push(match[1]);
  }
  const migrationsDir = join(base, "apps/api/prisma/migrations");
  const historicalRls = new Set();
  for (const dir of readdirSync(migrationsDir).sort()) {
    if (dir >= "20261226040000") continue;
    let sql;
    try {
      sql = readFileSync(join(migrationsDir, dir, "migration.sql"), "utf8");
    } catch {
      continue;
    }
    if (!sql.includes("ENABLE ROW LEVEL SECURITY")) continue;
    for (const match of sql.matchAll(/'([A-Z][A-Za-z0-9]+)'/g)) historicalRls.add(match[1]);
    for (const match of sql.matchAll(/ALTER TABLE "(\w+)" ENABLE ROW LEVEL SECURITY/g)) {
      historicalRls.add(match[1]);
    }
    for (const match of sql.matchAll(/CREATE POLICY \w+ ON "(\w+)"/g)) {
      historicalRls.add(match[1]);
    }
  }
  const classified = new Set([...A_MODELS, ...QR_MODELS, ...MERCHANT_MODELS, ...DOMAIN_MONITOR_MODELS, ...ALIPAY_MODELS, ...LLX_PAY_MODELS, ...B_MODELS, ...C_MODELS, ...historicalRls]);
  for (const model of tenantModels) {
    if (!classified.has(model)) {
      errors.push(`模型 ${model} 含 tenantId 但未做 RLS 分类（A/B/C/历史已启用均不在）`);
    }
  }

  // 前向迁移策略齐全性。
  const migration = readFileSync(
    join(migrationsDir, "20261226040000_tenant_rls_completion/migration.sql"),
    "utf8",
  );
  for (const model of A_MODELS) {
    if (!migration.includes(`'${model}'`)) {
      errors.push(`RLS 迁移缺少 A 类表 ${model}`);
    }
  }
  for (const policy of [
    "JobDeadLetter_tenant", "JobDeadLetter_platform",
    "JobAlert_tenant", "JobAlert_platform",
    "StoreSubscription_tenant_select", "StoreSubscription_tenant_update",
    "StoreSubscription_platform",
    "PlatformSubscriptionOrder_user", "PlatformSubscriptionOrder_platform",
    "SubscriptionReminder_tenant_select", "SubscriptionReminder_platform",
    "TenantMember_platform", "TenantBrand_platform", "AuditLog_platform",
  ]) {
    if (!migration.includes(`"${policy}"`)) {
      errors.push(`RLS 迁移缺少策略 ${policy}`);
    }
  }
  if (!migration.includes('REVOKE DELETE ON TABLE "TenantDomain" FROM llx_app')) {
    errors.push("RLS 迁移缺少 C 类 TenantDomain 的 REVOKE DELETE");
  }
  if (!migration.includes("FORCE ROW LEVEL SECURITY")) {
    errors.push("RLS 迁移缺少 FORCE ROW LEVEL SECURITY");
  }

  // 扫码支付前向迁移完整性：三表逐表策略 + FORCE RLS。
  const qrMigration = readFileSync(
    join(migrationsDir, "20261226060000_qr_payment_state_machine/migration.sql"),
    "utf8",
  );
  for (const model of QR_MODELS) {
    if (!qrMigration.includes(`'${model}'`)) {
      errors.push(`扫码支付迁移缺少租户表 ${model} 的 RLS 策略`);
    }
  }
  if (!qrMigration.includes("FORCE ROW LEVEL SECURITY")) {
    errors.push("扫码支付迁移缺少 FORCE ROW LEVEL SECURITY");
  }

  // 商家中心前向迁移完整性：四表逐表策略 + FORCE RLS + 授权收窄，
  // 且 Product/OrderItem 商家归属列随迁移落地。
  const merchantMigration = readFileSync(
    join(migrationsDir, "20261227010000_merchant_center/migration.sql"),
    "utf8",
  );
  for (const model of MERCHANT_MODELS) {
    if (!merchantMigration.includes(`'${model}'`)) {
      errors.push(`商家中心迁移缺少租户表 ${model} 的 RLS 策略`);
    }
    if (!merchantMigration.includes(`GRANT SELECT, INSERT, UPDATE ON TABLE "${model}" TO llx_app`)) {
      errors.push(`商家中心迁移缺少 ${model} 的 llx_app 收窄授权（SELECT/INSERT/UPDATE）`);
    }
  }
  if (!merchantMigration.includes("FORCE ROW LEVEL SECURITY")) {
    errors.push("商家中心迁移缺少 FORCE ROW LEVEL SECURITY");
  }
  for (const column of ['ALTER TABLE "Product" ADD COLUMN "merchantId"',
    'ALTER TABLE "OrderItem" ADD COLUMN "merchantId"']) {
    if (!merchantMigration.includes(column)) {
      errors.push(`商家中心迁移缺少归属列：${column}`);
    }
  }

  // 域名监控前向迁移完整性：三表逐表策略 + FORCE RLS + 授权收窄。
  const domainMonitorMigration = readFileSync(
    join(migrationsDir, "20261227030000_domain_monitor/migration.sql"),
    "utf8",
  );
  for (const model of DOMAIN_MONITOR_MODELS) {
    if (!domainMonitorMigration.includes(`'${model}'`)) {
      errors.push(`域名监控迁移缺少租户表 ${model} 的 RLS 策略`);
    }
    if (!domainMonitorMigration.includes(`GRANT SELECT, INSERT, UPDATE ON TABLE "${model}" TO llx_app`)) {
      errors.push(`域名监控迁移缺少 ${model} 的 llx_app 收窄授权（SELECT/INSERT/UPDATE）`);
    }
  }
  if (!domainMonitorMigration.includes("FORCE ROW LEVEL SECURITY")) {
    errors.push("域名监控迁移缺少 FORCE ROW LEVEL SECURITY");
  }

  // 支付宝官方前向迁移完整性：通知事件表策略 + FORCE RLS + 授权收窄，
  // 且 Payment 主体快照列、Refund 请求号唯一索引随迁移落地。
  const alipayMigration = readFileSync(
    join(migrationsDir, "20261228120000_alipay_official/migration.sql"),
    "utf8",
  );
  for (const model of ALIPAY_MODELS) {
    if (!alipayMigration.includes(`'${model}'`)) {
      errors.push(`支付宝迁移缺少租户表 ${model} 的 RLS 策略`);
    }
    if (!alipayMigration.includes(`GRANT SELECT, INSERT, UPDATE ON TABLE "${model}" TO llx_app`)) {
      errors.push(`支付宝迁移缺少 ${model} 的 llx_app 收窄授权（SELECT/INSERT/UPDATE）`);
    }
  }
  if (!alipayMigration.includes("FORCE ROW LEVEL SECURITY")) {
    errors.push("支付宝迁移缺少 FORCE ROW LEVEL SECURITY");
  }
  for (const fragment of [
    'ALTER TABLE "Payment" ADD COLUMN "alipayAppId"',
    'ALTER TABLE "Payment" ADD COLUMN "alipaySellerId"',
    'ALTER TABLE "Payment" ADD COLUMN "alipayBuyerId"',
    'ALTER TABLE "Refund" ADD COLUMN "providerRequestNo"',
    'CREATE UNIQUE INDEX "Refund_tenantId_providerRequestNo_key"',
    'CREATE UNIQUE INDEX "AlipayNotifyEvent_notifyId_key"',
  ]) {
    if (!alipayMigration.includes(fragment)) {
      errors.push(`支付宝迁移缺少：${fragment}`);
    }
  }

  // LLX Pay 前向迁移完整性：通知事件表策略 + FORCE RLS + 授权收窄，
  // 且枚举值与 Payment 订单号列随迁移落地。
  const llxPayMigration = readFileSync(
    join(migrationsDir, "20261228130000_llx_pay/migration.sql"),
    "utf8",
  );
  for (const model of LLX_PAY_MODELS) {
    if (!llxPayMigration.includes(`'${model}'`)) {
      errors.push(`LLX Pay 迁移缺少租户表 ${model} 的 RLS 策略`);
    }
    if (!llxPayMigration.includes(`GRANT SELECT, INSERT, UPDATE ON TABLE "${model}" TO llx_app`)) {
      errors.push(`LLX Pay 迁移缺少 ${model} 的 llx_app 收窄授权（SELECT/INSERT/UPDATE）`);
    }
  }
  if (!llxPayMigration.includes("FORCE ROW LEVEL SECURITY")) {
    errors.push("LLX Pay 迁移缺少 FORCE ROW LEVEL SECURITY");
  }
  for (const fragment of [
    `ALTER TYPE "PaymentProviderType" ADD VALUE IF NOT EXISTS 'LLX_PAY'`,
    'ALTER TABLE "Payment" ADD COLUMN "llxPayOrderNo"',
    'CREATE UNIQUE INDEX "LlxPayNotifyEvent_orderNo_eventType_key"',
  ]) {
    if (!llxPayMigration.includes(fragment)) {
      errors.push(`LLX Pay 迁移缺少：${fragment}`);
    }
  }

  // B-U 前向迁移完整性 + schema 邀请码列已删除。
  const buMigration = readFileSync(
    join(migrationsDir, "20261226050000_store_application_rls/migration.sql"),
    "utf8",
  );
  for (const policy of [
    "StoreApplication_owner_select", "StoreApplication_owner_insert",
    "StoreApplication_owner_update", "StoreApplication_platform",
  ]) {
    if (!buMigration.includes(`"${policy}"`)) {
      errors.push(`B-U 迁移缺少策略 ${policy}`);
    }
  }
  if (!buMigration.includes('ALTER TABLE "StoreApplication" FORCE ROW LEVEL SECURITY')) {
    errors.push("B-U 迁移缺少 StoreApplication FORCE ROW LEVEL SECURITY");
  }
  if (!buMigration.includes('DROP COLUMN IF EXISTS "inviteCode"')) {
    errors.push("B-U 迁移缺少 StoreApplication.inviteCode 列删除（邀请码明文整改）");
  }
  const storeApplicationBlock = schema.match(/^model StoreApplication \{([\s\S]*?)^\}/m)?.[1] ?? "";
  if (/^\s+inviteCode\s/m.test(storeApplicationBlock)) {
    errors.push("schema StoreApplication 仍有 inviteCode 列：邀请码明文不得落库，只存 parentTenantId");
  }
  if (!/^\s+parentTenantId\s/m.test(storeApplicationBlock)) {
    errors.push("schema StoreApplication 缺少 parentTenantId（上级关系唯一落库字段）");
  }

  // 个人头像资产迁移完整性：用户所有权 RLS + 令牌读 + 通知分类。
  const avatarMigrationPath = join(
    migrationsDir, "20261226090000_profile_avatar_notifications", "migration.sql",
  );
  let avatarMigration = "";
  try { avatarMigration = readFileSync(avatarMigrationPath, "utf8"); } catch { /* 下方报错 */ }
  for (const policy of [
    "UserAvatarAsset_token_read", "UserAvatarAsset_owner_insert",
    "UserAvatarAsset_owner_update",
  ]) {
    if (!avatarMigration.includes(`"${policy}"`)) {
      errors.push(`头像资产迁移缺少策略 ${policy}`);
    }
  }
  if (!avatarMigration.includes('ALTER TABLE "UserAvatarAsset" FORCE ROW LEVEL SECURITY')) {
    errors.push("头像资产迁移缺少 FORCE ROW LEVEL SECURITY");
  }
  if (!avatarMigration.includes('ADD COLUMN "category"')) {
    errors.push("头像资产迁移缺少 Notification.category 列");
  }

  return { errors, tenantModelCount: tenantModels.length };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { errors, tenantModelCount } = checkRlsAccess();
  if (errors.length > 0) {
    console.error(`RLS 静态扫描失败（${errors.length} 项）：`);
    for (const error of errors) console.error(`- ${error}`);
    process.exit(1);
  }
  console.log(
    `RLS 静态扫描通过：A 类 ${A_MODELS.length} + 扫码支付 A 类 ${QR_MODELS.length} + 商家中心 A 类 ${MERCHANT_MODELS.length} + 域名监控 A 类 ${DOMAIN_MONITOR_MODELS.length} + 支付宝 A 类 ${ALIPAY_MODELS.length} + B 类 ${B_MODELS.length} + B-U 类 ${BU_MODELS.length} 模型无裸访问，` +
    `含 tenantId 模型 ${tenantModelCount} 个全部分类，平台 client 使用点均已登记。`,
  );
}
