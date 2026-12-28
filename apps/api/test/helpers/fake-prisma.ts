import type { PrismaClient } from "@prisma/client";

/**
 * 内存假 Prisma，仅供隔离测试与性能/安全脚本使用，绝不连接真实数据库。
 *
 * 模拟的语义（与真实 PostgreSQL 的差异必须在报告中声明）：
 * - 唯一约束：create/upsert 冲突抛 { code: "P2002" }，与 Prisma 一致；
 * - 回调式 $transaction：全局互斥串行执行，抛错时按快照整体回滚。
 *   这近似串行化隔离，比生产默认 READ COMMITTED 更强，因此并发测试
 *   通过只证明路由逻辑与唯一约束兜底成立，不证明真实库的锁行为；
 * - 数组式 $transaction：顺序等待已创建的 Promise，无回滚语义
 *   （真实 Prisma 数组事务有回滚，此处为已知差异）；
 * - $executeRaw 仅识别订单库存条件更新与 set_config，其余返回 1；
 * - 不模拟 RLS、触发器、外键与索引性能。
 */

export type FakeRow = Record<string, any>;
export type FakeTables = Record<string, FakeRow[]>;

const UNIQUE_CONSTRAINTS: Record<string, string[][]> = {
  user: [["email"]],
  session: [["tokenHash"]],
  authToken: [["tokenHash"]],
  userMfaRecoveryCode: [["codeHash"]],
  platformAdmin: [["userId"]],
  tenant: [["slug"], ["inviteCode"]],
  tenantDomain: [["hostname"]],
  tenantMember: [
    ["tenantId", "email"],
    ["tenantId", "userId"],
  ],
  tenantCustomer: [["tenantId", "userId"]],
  product: [
    ["tenantId", "sku"],
    ["tenantId", "slug"],
  ],
  order: [
    ["tenantId", "orderNo"],
    ["tenantId", "idempotencyKey"],
  ],
  payment: [
    ["tenantId", "idempotencyKey"],
    ["provider", "providerTradeId"],
  ],
  outboxEvent: [["tenantId", "dedupeKey"]],
  pointEntry: [["tenantId", "dedupeKey"]],
  storageAsset: [["objectKey"]],
  userAvatarAsset: [["objectKey"]],
  qrListenerDevice: [
    ["tenantId", "keyId"],
  ],
  qrCallbackNonce: [["tenantId", "deviceId", "nonce"]],
  qrCallbackEvent: [["tenantId", "deviceId", "eventId"]],
  paymentProviderConfig: [["tenantId", "code"]],
  refund: [
    ["tenantId", "idempotencyKey"],
    ["tenantId", "providerRefundId"],
    ["tenantId", "providerRequestNo"],
  ],
  webhookEvent: [["tenantId", "provider", "eventId"]],
  alipayNotifyEvent: [["notifyId"]],
  llxPayNotifyEvent: [["orderNo", "eventType"]],
  storePlan: [["code"]],
  systemDomainSuffix: [["suffix"]],
  forbiddenWord: [["word"]],
  merchantApplication: [["hostname"]],
  tenantBrand: [["tenantId"]],
  productBrand: [["tenantId", "name"]],
  storeApplication: [["hostname"], ["userId", "idempotencyKey"], ["createdTenantId"]],
  storeSubscription: [["tenantId"]],
  platformSubscriptionOrder: [["orderNo"], ["idempotencyKey"]],
  financeLedgerEntry: [["tenantId", "businessKey"]],
  merchant: [["tenantId", "userId"], ["applicationId"], ["shopTenantId"], ["hostname"]],
  merchantSettlement: [["tenantId", "merchantId", "orderId"]],
  merchantOrderNote: [["tenantId", "merchantId", "orderId"]],
  fundAccount: [["tenantId", "ownerType", "ownerName"]],
  passkeyCredential: [["credentialId"]],
  mfaTotpUse: [["userId", "counter"]],
  authAuditArchive: [["day", "action", "reason"]],
  epayMerchant: [["pid"]],
  epayChannel: [["code"]],
  epayOrder: [["tradeNo"], ["merchantId", "outTradeNo"]],
  epaySettle: [["settleNo"]],
  epayMerchantGroup: [["name"]],
  epayBlacklist: [["type", "value"]],
  epayInviteCode: [["code"]],
  epayDomainWhitelist: [["merchantId", "domain", "type"]],
  epayTransfer: [["transferNo"]],
};

/** include 关系：[目标表, 外键字段, 是否在父行上] */
const RELATIONS: Record<string, Record<string, [string, string, boolean]>> = {
  user: { platformAdmin: ["platformAdmin", "userId", false] },
  session: { user: ["user", "userId", true] },
  authToken: { user: ["user", "userId", true] },
  passkeyCredential: { user: ["user", "userId", true] },
  userIdentity: { user: ["user", "userId", true] },
  tenantDomain: { tenant: ["tenant", "tenantId", true] },
  tenant: {
    parentTenant: ["tenant", "parentTenantId", true],
    storeSubscription: ["storeSubscription", "tenantId", false],
    merchantShop: ["merchant", "shopTenantId", false],
  },
  tenantBrand: { tenant: ["tenant", "tenantId", true] },
  order: {
    items: ["orderItem", "orderId", false],
    payments: ["payment", "orderId", false],
    refunds: ["refund", "orderId", false],
    orderEvents: ["orderEvent", "orderId", false],
    deliveries: ["delivery", "orderId", false],
    fulfillmentTasks: ["fulfillmentTask", "orderId", false],
    shipments: ["shipment", "orderId", false],
  },
  payment: {
    order: ["order", "orderId", true],
    providerConfig: ["paymentProviderConfig", "providerConfigId", true],
    qrProofAsset: ["storageAsset", "qrProofAssetId", true],
    qrCallbackEvents: ["qrCallbackEvent", "paymentId", false],
    logs: ["paymentLog", "paymentId", false],
    refunds: ["refund", "paymentId", false],
  },
  refund: {
    payment: ["payment", "paymentId", true],
    order: ["order", "orderId", true],
  },
  alipayNotifyEvent: {
    payment: ["payment", "paymentId", true],
    providerConfig: ["paymentProviderConfig", "providerConfigId", true],
  },
  llxPayNotifyEvent: {
    payment: ["payment", "paymentId", true],
    providerConfig: ["paymentProviderConfig", "providerConfigId", true],
  },
  qrCallbackEvent: {
    payment: ["payment", "paymentId", true],
    device: ["qrListenerDevice", "deviceId", true],
  },
  qrListenerDevice: {
    providerConfig: ["paymentProviderConfig", "providerConfigId", true],
  },
  orderItem: {
    product: ["product", "productId", true],
    order: ["order", "orderId", true],
    merchant: ["merchant", "merchantId", true],
  },
  merchant: {
    application: ["merchantApplication", "applicationId", true],
    products: ["product", "merchantId", false],
    settlements: ["merchantSettlement", "merchantId", false],
    withdrawals: ["merchantWithdrawal", "merchantId", false],
  },
  product: {
    merchant: ["merchant", "merchantId", true],
    category: ["productCategory", "categoryId", true],
    images: ["productImage", "productId", false],
    variants: ["productVariant", "productId", false],
  },
  storeApplication: {
    orders: ["platformSubscriptionOrder", "applicationId", false],
    user: ["user", "userId", true],
  },
  platformSubscriptionOrder: {
    application: ["storeApplication", "applicationId", true],
    user: ["user", "userId", true],
    tenant: ["tenant", "tenantId", true],
  },
  storageAsset: { digitalAssets: ["digitalAsset", "storageAssetId", false] },
};

function toComparable(value: any): any {
  return value instanceof Date ? value.getTime() : value;
}

function valuesEqual(a: any, b: any): boolean {
  return toComparable(a) === toComparable(b);
}

function matchCondition(actual: any, condition: any): boolean {
  if (condition === null || condition === undefined) {
    return actual === null || actual === undefined;
  }
  if (condition instanceof Date || typeof condition !== "object") {
    return valuesEqual(actual, condition);
  }
  if (Array.isArray(condition)) return condition.some((item) => valuesEqual(actual, item));
  // JSON path 条件：{ path: ["ipHash"], equals: "..." }
  if (Array.isArray(condition.path) && "equals" in condition) {
    let cursor = actual;
    for (const key of condition.path) cursor = cursor?.[key];
    return valuesEqual(cursor, condition.equals);
  }
  for (const [op, operand] of Object.entries(condition)) {
    switch (op) {
      case "equals":
        if (!valuesEqual(actual, operand)) return false;
        break;
      case "not":
        if (operand === null ? actual == null : matchCondition(actual, operand)) return false;
        break;
      case "in":
        if (!(operand as any[]).some((item) => valuesEqual(actual, item))) return false;
        break;
      case "notIn":
        if ((operand as any[]).some((item) => valuesEqual(actual, item))) return false;
        break;
      case "gt":
        if (!(toComparable(actual) > toComparable(operand))) return false;
        break;
      case "gte":
        if (!(toComparable(actual) >= toComparable(operand))) return false;
        break;
      case "lt":
        if (!(toComparable(actual) < toComparable(operand))) return false;
        break;
      case "lte":
        if (!(toComparable(actual) <= toComparable(operand))) return false;
        break;
      case "contains": {
        const haystack = String(actual ?? "");
        const needle = String(operand);
        const insensitive = condition.mode === "insensitive";
        if (
          !(insensitive
            ? haystack.toLowerCase().includes(needle.toLowerCase())
            : haystack.includes(needle))
        )
          return false;
        break;
      }
      case "startsWith":
        if (!String(actual ?? "").startsWith(String(operand))) return false;
        break;
      case "mode":
        break;
      default:
        // 未知操作符按不匹配处理，避免假阳性通过。
        return false;
    }
  }
  return true;
}

/** 把复合唯一键 where（如 tenantId_idempotencyKey: {...}）摊平。 */
function flattenWhere(where: FakeRow | undefined): FakeRow {
  const flat: FakeRow = {};
  for (const [key, value] of Object.entries(where ?? {})) {
    if (
      value &&
      typeof value === "object" &&
      !(value instanceof Date) &&
      !Array.isArray(value) &&
      key.includes("_") &&
      Object.values(value).every(
        (item) => item === null || typeof item !== "object" || item instanceof Date,
      ) &&
      !("path" in value)
    ) {
      Object.assign(flat, value);
    } else {
      flat[key] = value;
    }
  }
  return flat;
}

function applySelect(row: FakeRow, select: FakeRow | undefined): FakeRow {
  if (!select) return structuredClone(row);
  const picked: FakeRow = {};
  for (const [key, enabled] of Object.entries(select)) {
    if (enabled) picked[key] = structuredClone(row[key]);
  }
  return picked;
}

function sortRows(rows: FakeRow[], orderBy: any): FakeRow[] {
  if (!orderBy) return rows;
  const specs = Array.isArray(orderBy) ? orderBy : [orderBy];
  return [...rows].sort((a, b) => {
    for (const spec of specs) {
      const [field, direction] = Object.entries(spec)[0] as [string, string];
      const left = toComparable(a[field]);
      const right = toComparable(b[field]);
      if (left === right) continue;
      const order = left < right ? -1 : 1;
      return direction === "desc" ? -order : order;
    }
    return 0;
  });
}

export interface FakePrisma {
  prisma: PrismaClient;
  tables: FakeTables;
  seed: (model: string, rows: FakeRow[]) => FakeRow[];
}

export function createFakePrisma(): FakePrisma {
  const tables: FakeTables = {};
  let sequence = 0;
  let txChain: Promise<unknown> = Promise.resolve();

  const table = (model: string): FakeRow[] => (tables[model] ??= []);

  // 关系过滤：to-one 直接嵌套 where / { is }，to-many 支持 some/every/none。
  function matchesWhere(model: string, row: FakeRow, where: FakeRow | undefined): boolean {
    for (const [key, condition] of Object.entries(flattenWhere(where))) {
      if (key === "OR") {
        if (!(condition as FakeRow[]).some((sub) => matchesWhere(model, row, sub))) return false;
        continue;
      }
      if (key === "AND") {
        if (!(condition as FakeRow[]).every((sub) => matchesWhere(model, row, sub))) return false;
        continue;
      }
      if (key === "NOT") {
        if (matchesWhere(model, row, condition as FakeRow)) return false;
        continue;
      }
      const relation = RELATIONS[model]?.[key];
      if (relation && condition && typeof condition === "object" && !(condition instanceof Date)) {
        const [targetModel, foreignKey, onParent] = relation;
        if (onParent) {
          const target = table(targetModel).find((item) => item.id === row[foreignKey]);
          const nested = (condition as FakeRow).is ?? condition;
          if (!target || !matchesWhere(targetModel, target, nested)) return false;
        } else {
          const children = table(targetModel).filter((item) => item[foreignKey] === row.id);
          const cond = condition as FakeRow;
          if (cond.some && !children.some((child) => matchesWhere(targetModel, child, cond.some))) return false;
          if (cond.every && !children.every((child) => matchesWhere(targetModel, child, cond.every))) return false;
          if (cond.none && children.some((child) => matchesWhere(targetModel, child, cond.none))) return false;
          if (!cond.some && !cond.every && !cond.none &&
              !children.some((child) => matchesWhere(targetModel, child, cond))) return false;
        }
        continue;
      }
      if (!matchCondition(row[key], condition)) return false;
    }
    return true;
  }

  function checkUnique(model: string, candidate: FakeRow, excludeId?: string): void {
    for (const fields of UNIQUE_CONSTRAINTS[model] ?? []) {
      if (fields.some((field) => candidate[field] === null || candidate[field] === undefined)) {
        continue;
      }
      const clash = table(model).some(
        (row) =>
          row.id !== excludeId &&
          fields.every((field) => valuesEqual(row[field], candidate[field])),
      );
      if (clash) {
        const error = new Error(
          `Unique constraint failed on the fields: (${fields.join(",")})`,
        ) as Error & { code: string };
        error.code = "P2002";
        throw error;
      }
    }
  }

  function withRelations(model: string, row: FakeRow, include: FakeRow | undefined): FakeRow {
    const output = structuredClone(row);
    if (!include) return output;
    for (const [key, spec] of Object.entries(include)) {
      if (!spec) continue;
      const relation = RELATIONS[model]?.[key];
      if (!relation) {
        output[key] = null;
        continue;
      }
      const [targetModel, foreignKey, onParent] = relation;
      const options = typeof spec === "object" ? spec : {};
      if (onParent) {
        const target = table(targetModel).find((item) => item.id === row[foreignKey]);
        output[key] = target
          ? options.select
            ? present(targetModel, target, { select: options.select })
            : withRelations(targetModel, target, options.include)
          : null;
      } else {
        let children = table(targetModel).filter(
          (item) => item[foreignKey] === row.id && matchesWhere(targetModel, item, options.where),
        );
        children = sortRows(children, options.orderBy);
        if (options.take) children = children.slice(0, options.take);
        const presented = children.map((child) =>
          options.select
            ? present(targetModel, child, { select: options.select })
            : withRelations(targetModel, child, options.include),
        );
        // 一对一反向关系返回单个对象或 null，而非数组。
        const singularReverse =
          (model === "user" && key === "platformAdmin") ||
          (model === "tenant" && (key === "storeSubscription" || key === "merchantShop"));
        output[key] = singularReverse ? (presented[0] ?? null) : presented;
      }
    }
    return output;
  }

  function present(model: string, row: FakeRow, args: any): FakeRow {
    if (args?.select) {
      const relationKeys = Object.keys(args.select).filter(
        (key) => RELATIONS[model]?.[key] && typeof args.select[key] === "object",
      );
      if (!relationKeys.length) return applySelect(row, args.select);
      const include: FakeRow = {};
      for (const key of relationKeys) include[key] = args.select[key];
      const resolved = withRelations(model, row, include);
      const picked = applySelect(row, args.select);
      for (const key of relationKeys) picked[key] = resolved[key] ?? null;
      return picked;
    }
    return withRelations(model, row, args?.include);
  }

  function createRow(model: string, data: FakeRow): FakeRow {
    const { ...fields } = data;
    // 与真实 Prisma 一致：undefined 字段视为未提供，走列默认值。
    for (const key of Object.keys(fields)) {
      if (fields[key] === undefined) delete fields[key];
    }
    const nested: Array<[string, any]> = [];
    for (const [key, value] of Object.entries(fields)) {
      if (value && typeof value === "object" && !(value instanceof Date) && "create" in value) {
        nested.push([key, value.create]);
        delete fields[key];
      }
    }
    const row: FakeRow = {
      id: fields.id ?? `${model}-${++sequence}`,
      createdAt: new Date(),
      updatedAt: new Date(),
      // 与 schema @default(now()) 对齐的常用字段。
      ...(model === "session" ? { lastSeenAt: new Date(), revokedAt: null } : {}),
      ...(model === "webhookEvent" ? { receivedAt: new Date(), processedAt: null } : {}),
      ...(model === "payment"
        ? { qrState: null, qrProofAssetId: null, qrSubmittedAt: null, qrStateVersion: 0, qrVerifyClaimedAt: null, qrVerifyClaimedByDeviceId: null, qrLastCallbackAt: null, qrProofUrl: null, qrReference: null, refundedMinor: 0, method: null, qrReviewNote: null, qrReviewedAt: null, providerTradeId: null, checkoutUrl: null, paidAt: null, expiresAt: null, alipayAppId: null, alipaySellerId: null, alipayBuyerId: null, llxPayOrderNo: null }
        : {}),
      ...(model === "alipayNotifyEvent"
        ? { providerConfigId: null, paymentId: null, notifyType: null, notifyTime: null, tradeStatus: null, outTradeNo: null, tradeNo: null, appId: null, sellerId: null, buyerId: null, totalAmountMinor: null, signatureValid: false, status: "RECEIVED", detail: null, attempts: 1, receivedAt: new Date(), processedAt: null }
        : {}),
      ...(model === "llxPayNotifyEvent"
        ? { providerConfigId: null, paymentId: null, outTradeNo: null, llxMerchantId: null, amountMinor: null, signatureValid: false, status: "RECEIVED", detail: null, attempts: 1, receivedAt: new Date(), processedAt: null }
        : {}),
      ...(model === "qrListenerDevice"
        ? { status: "ACTIVE", secretVersion: 1, createdById: null, lastSeenAt: null, lastCallbackAt: null, rotatedAt: null, revokedAt: null, revokedById: null }
        : {}),
      ...(model === "qrCallbackEvent"
        ? { paymentId: null, providerTradeId: null, amountMinor: null, currency: null, outcome: "RECEIVED", reason: null, signatureValid: true, receivedAt: new Date(), processedAt: null }
        : {}),
      ...(model === "storageAsset"
        ? { visibility: "PRIVATE", status: "PENDING", bucket: null, sha256: null, publicUrl: null, createdById: null, orderId: null }
        : {}),
      ...(model === "refund"
        ? { status: "CREATED", stateVersion: 0, attemptCount: 0, providerRefundId: null, providerRequestNo: null, failureCode: null, failureMessage: null, submittedAt: null, completedAt: null, nextRetryAt: null }
        : {}),
      ...(model === "epayMerchant"
        ? { status: "ACTIVE", isMallInternal: false, feeBpsOverride: null, groupId: null, inviteCodeUsed: null, balanceMinor: 0, frozenMinor: 0, keyVersion: 1, keyRotatedAt: null, contactName: null, contactEmail: null, encryptedSettleAccount: null, settleAccountMasked: null, remark: null }
        : {}),
      ...(model === "epayChannel"
        ? { mode: "QR_MANUAL", enabled: false, weight: 1, feeBps: 0, minAmountMinor: null, maxAmountMinor: null, dailyLimitMinor: null, qrCodeUrl: null, accountName: null, instructions: null, encryptedConfig: null, configKeys: null, sort: 0, remark: null }
        : {}),
      ...(model === "epayOrder"
        ? { status: "PENDING", source: "EXTERNAL", feeMinor: 0, netMinor: 0, notifyUrl: null, returnUrl: null, param: null, clientIp: null, device: null, buyer: null, receivingCodeId: null, receivingQrCodeUrl: null, receivingAccountName: null, channelTradeNo: null, notifyStatus: "PENDING", notifyAttempts: 0, lastNotifyAt: null, paidAt: null, closedAt: null, expiresAt: null, mallTenantId: null, mallOrderId: null, mallPaymentId: null, mallSyncedAt: null }
        : {}),
      ...(model === "epaySettle" ? { status: "PENDING", encryptedAccount: null, accountMasked: null, remark: null, reviewedByUserId: null, reviewedAt: null, reviewNote: null, paidAt: null } : {}),
      ...(model === "epayTransfer" ? { status: "PENDING", feeMinor: 0, encryptedAccount: null, accountMasked: null, remark: null, reviewedByUserId: null, reviewedAt: null, reviewNote: null, paidAt: null } : {}),
      ...(model === "epayInviteCode" ? { groupId: null, maxUses: 1, usedCount: 0, enabled: true, expiresAt: null, remark: null } : {}),
      ...(model === "epayBlacklist" ? { reason: null, enabled: true, expiresAt: null } : {}),
      ...(model === "epayReceivingCode" ? { qrCodeUrl: null, accountName: null, enabled: true, weight: 1, dailyLimitMinor: null, sort: 0, remark: null } : {}),
      ...(model === "epayDomainWhitelist" ? { type: "ALL", enabled: true, remark: null } : {}),
      ...(model === "epayComplaint" ? { category: null, status: "PENDING", reply: null, handledByUserId: null, handledAt: null, ip: null } : {}),
      ...(model === "epaySplitRecord" ? { status: "PENDING", remark: null, executedAt: null } : {}),
      ...(model === "epayAnnouncement" ? { enabled: true, pinned: false, startsAt: null, endsAt: null } : {}),
      ...(model === "outboxEvent"
        ? { dedupeKey: null, status: "PENDING", attempts: 0 }
        : {}),
      ...fields,
    };
    checkUnique(model, row);
    table(model).push(row);
    for (const [key, create] of nested) {
      const relation = RELATIONS[model]?.[key];
      if (!relation) continue;
      const [targetModel, foreignKey] = relation;
      const items = Array.isArray(create) ? create : [create];
      for (const item of items) {
        createRow(targetModel, { ...item, [foreignKey]: row.id });
      }
    }
    return row;
  }

  function updateRow(model: string, row: FakeRow, data: FakeRow): FakeRow {
    const next = { ...row };
    for (const [key, value] of Object.entries(data)) {
      if (value === undefined) continue;
      if (value && typeof value === "object" && !(value instanceof Date)) {
        if ("increment" in value) {
          next[key] = (next[key] ?? 0) + value.increment;
          continue;
        }
        if ("decrement" in value) {
          next[key] = (next[key] ?? 0) - value.decrement;
          continue;
        }
      }
      next[key] = value;
    }
    next.updatedAt = new Date();
    checkUnique(model, next, row.id);
    Object.assign(row, next);
    return row;
  }

  function delegate(model: string) {
    return {
      async findUnique(args: any = {}) {
        const row = table(model).find((item) => matchesWhere(model, item, args.where));
        return row ? present(model, row, args) : null;
      },
      async findFirst(args: any = {}) {
        const rows = sortRows(
          table(model).filter((item) => matchesWhere(model, item, args.where)),
          args.orderBy,
        );
        return rows[0] ? present(model, rows[0], args) : null;
      },
      async findFirstOrThrow(args: any = {}) {
        const rows = sortRows(
          table(model).filter((item) => matchesWhere(model, item, args.where)),
          args.orderBy,
        );
        if (!rows[0]) {
          const error = new Error("Record not found") as Error & { code: string };
          error.code = "P2025";
          throw error;
        }
        return present(model, rows[0], args);
      },
      async findUniqueOrThrow(args: any = {}) {
        const row = table(model).find((item) => matchesWhere(model, item, args.where));
        if (!row) {
          const error = new Error("Record not found") as Error & { code: string };
          error.code = "P2025";
          throw error;
        }
        return present(model, row, args);
      },
      async findMany(args: any = {}) {
        let rows = sortRows(
          table(model).filter((item) => matchesWhere(model, item, args.where)),
          args.orderBy,
        );
        if (args.skip) rows = rows.slice(args.skip);
        if (args.take) rows = rows.slice(0, args.take);
        return rows.map((row) => present(model, row, args));
      },
      async count(args: any = {}) {
        return table(model).filter((item) => matchesWhere(model, item, args.where)).length;
      },
      async aggregate(args: any = {}) {
        const rows = table(model).filter((item) => matchesWhere(model, item, args.where));
        const sum: FakeRow = {};
        for (const field of Object.keys(args._sum ?? {})) {
          sum[field] = rows.length ? rows.reduce((total, row) => total + (row[field] ?? 0), 0) : null;
        }
        const avg: FakeRow = {};
        for (const field of Object.keys(args._avg ?? {})) {
          avg[field] = rows.length
            ? rows.reduce((total, row) => total + (row[field] ?? 0), 0) / rows.length
            : null;
        }
        return { _sum: sum, _avg: avg, _count: { _all: rows.length } };
      },
      async groupBy(args: any = {}) {
        const rows = table(model).filter((item) => matchesWhere(model, item, args.where));
        const by: string[] = Array.isArray(args.by) ? args.by : [args.by];
        const groups = new Map<string, FakeRow[]>();
        for (const row of rows) {
          const key = JSON.stringify(by.map((field) => row[field] ?? null));
          groups.set(key, [...(groups.get(key) ?? []), row]);
        }
        return [...groups.values()].map((groupRows) => {
          const out: FakeRow = {};
          for (const field of by) out[field] = groupRows[0][field] ?? null;
          if (args._count) out._count = { _all: groupRows.length };
          if (args._sum) {
            out._sum = {};
            for (const field of Object.keys(args._sum)) {
              out._sum[field] = groupRows.reduce((total, row) => total + (row[field] ?? 0), 0);
            }
          }
          return out;
        });
      },
      async create(args: any) {
        return present(model, createRow(model, args.data), args);
      },
      async createMany(args: any) {
        const items = Array.isArray(args.data) ? args.data : [args.data];
        for (const item of items) createRow(model, item);
        return { count: items.length };
      },
      async update(args: any) {
        const row = table(model).find((item) => matchesWhere(model, item, args.where));
        if (!row) {
          const error = new Error("Record to update not found") as Error & { code: string };
          error.code = "P2025";
          throw error;
        }
        return present(model, updateRow(model, row, args.data), args);
      },
      async updateMany(args: any) {
        const rows = table(model).filter((item) => matchesWhere(model, item, args.where));
        for (const row of rows) updateRow(model, row, args.data);
        return { count: rows.length };
      },
      async upsert(args: any) {
        const row = table(model).find((item) => matchesWhere(model, item, args.where));
        if (row) return present(model, updateRow(model, row, args.update), args);
        return present(model, createRow(model, args.create), args);
      },
      async delete(args: any) {
        const index = table(model).findIndex((item) => matchesWhere(model, item, args.where));
        if (index < 0) {
          const error = new Error("Record to delete not found") as Error & { code: string };
          error.code = "P2025";
          throw error;
        }
        const [removed] = table(model).splice(index, 1);
        return present(model, removed, args);
      },
      async deleteMany(args: any = {}) {
        const before = table(model).length;
        tables[model] = table(model).filter((item) => !matchesWhere(model, item, args.where));
        return { count: before - tables[model].length };
      },
    };
  }

  const client: Record<string, any> = {
    $transaction: async (arg: any) => {
      if (Array.isArray(arg)) return Promise.all(arg);
      const run = async () => {
        const snapshot = structuredClone(tables);
        try {
          return await arg(prismaProxy);
        } catch (error) {
          for (const key of Object.keys(tables)) delete tables[key];
          Object.assign(tables, snapshot);
          throw error;
        }
      };
      const result = txChain.then(run, run);
      txChain = result.catch(() => undefined);
      return result;
    },
    $executeRaw: async (strings: TemplateStringsArray, ...values: any[]) => {
      const sql = strings.join("?");
      if (sql.includes("set_config")) return 1;
      if (sql.includes('UPDATE "Product"') && sql.includes("reservedStock")) {
        // app.ts 订单预留：values = [quantity, tenantId, productId, quantity]
        const [quantity, tenantId, productId] = values;
        const product = table("product").find(
          (item) => item.id === productId && item.tenantId === tenantId,
        );
        if (
          !product ||
          product.status !== "ACTIVE" ||
          product.stock - product.reservedStock < quantity
        ) {
          return 0;
        }
        product.reservedStock += quantity;
        product.updatedAt = new Date();
        return 1;
      }
      return 1;
    },
    $queryRaw: async () => [{ "?column?": 1 }],
    $disconnect: async () => undefined,
  };

  const prismaProxy = new Proxy(client, {
    get(target, prop) {
      if (typeof prop !== "string" || prop === "then") return undefined;
      if (prop in target) return target[prop];
      return delegate(prop);
    },
  }) as unknown as PrismaClient;

  return {
    prisma: prismaProxy,
    tables,
    seed(model, rows) {
      return rows.map((row) => createRow(model, row));
    },
  };
}
