import { randomBytes } from "node:crypto";
import { DEFAULT_MERCHANT_DOMAIN_SUFFIX } from "./domain-service.js";
import { badRequest, conflict } from "./errors.js";

/**
 * 商家中心领域逻辑（商家≠分站）：
 * - 商家是平台店铺内入驻经营者，隶属单个平台店铺、按佣金结算；
 * - 申请未命中违禁词时提交即自动通过，命中转人工审核；审核通过同事务
 *   创建 Merchant 并自动配置商家域名（默认 前缀.example.net）与独立
 *   后台（子租户 + 店主成员 + 品牌 + 主域名，无套餐订阅、不可开下级
 *   分站；分站走 example.com + 套餐，见商业中心）；
 * - 冻结/恢复同步 Merchant、其平台内商品与独立店铺/域名；
 * - 结算按订单生成并快照佣金率，审核通过后计入可提现余额；
 * - 提现只做申请与审核记录，真实打款在线下完成，不冒充自动出款。
 */

export const MERCHANT_SCOPE = "MERCHANT_IN_PLATFORM" as const;
export const DEFAULT_COMMISSION_RATE_BPS = 1000;
export const SETTLEABLE_ORDER_STATUSES = ["PAID", "PROCESSING", "FULFILLED"] as const;

type Tx = any;

export function calculateCommission(grossMinor: number, commissionRateBps: number): {
  grossMinor: number;
  commissionRateBps: number;
  commissionMinor: number;
  netMinor: number;
} {
  if (!Number.isInteger(grossMinor) || grossMinor < 0) {
    throw badRequest("结算金额必须是非负整数（分）");
  }
  if (!Number.isInteger(commissionRateBps) || commissionRateBps < 0 || commissionRateBps > 10000) {
    throw badRequest("佣金率必须在 0 到 10000 基点之间");
  }
  const commissionMinor = Math.floor((grossMinor * commissionRateBps) / 10000);
  return { grossMinor, commissionRateBps, commissionMinor, netMinor: grossMinor - commissionMinor };
}

/** 订单明细归属某商家的判定条件：优先下单快照，存量 NULL 行按商品现归属回退。 */
export function merchantOrderItemWhere(tenantId: string, merchantId: string): Record<string, unknown> {
  return {
    tenantId,
    OR: [
      { merchantId },
      { merchantId: null, product: { merchantId } },
    ],
  };
}

export interface MerchantBalance {
  currency: string;
  approvedNetMinor: number;
  pendingSettlementNetMinor: number;
  withdrawalHeldMinor: number;
  withdrawalPaidMinor: number;
  availableMinor: number;
}

/**
 * 可提现余额 = 已审核结算净额 - 提现占用（PENDING/APPROVED/PAID）。
 * REJECTED/CANCELLED 提现不占用。按币种分别计算，不跨币种抵扣。
 */
export async function merchantBalances(
  tx: Tx,
  tenantId: string,
  merchantId: string,
): Promise<MerchantBalance[]> {
  const [settlements, withdrawals] = await Promise.all([
    tx.merchantSettlement.findMany({
      where: { tenantId, merchantId, status: { in: ["PENDING", "APPROVED"] } },
      select: { status: true, netMinor: true, currency: true },
    }),
    tx.merchantWithdrawal.findMany({
      where: { tenantId, merchantId, status: { in: ["PENDING", "APPROVED", "PAID"] } },
      select: { status: true, amountMinor: true, currency: true },
    }),
  ]);
  const byCurrency = new Map<string, MerchantBalance>();
  const bucket = (currency: string): MerchantBalance => {
    let row = byCurrency.get(currency);
    if (!row) {
      row = {
        currency,
        approvedNetMinor: 0,
        pendingSettlementNetMinor: 0,
        withdrawalHeldMinor: 0,
        withdrawalPaidMinor: 0,
        availableMinor: 0,
      };
      byCurrency.set(currency, row);
    }
    return row;
  };
  for (const item of settlements) {
    const row = bucket(item.currency);
    if (item.status === "APPROVED") row.approvedNetMinor += item.netMinor;
    else row.pendingSettlementNetMinor += item.netMinor;
  }
  for (const item of withdrawals) {
    const row = bucket(item.currency);
    if (item.status === "PAID") row.withdrawalPaidMinor += item.amountMinor;
    else row.withdrawalHeldMinor += item.amountMinor;
  }
  for (const row of byCurrency.values()) {
    row.availableMinor = row.approvedNetMinor - row.withdrawalHeldMinor - row.withdrawalPaidMinor;
  }
  return [...byCurrency.values()].sort((a, b) => a.currency.localeCompare(b.currency));
}

/** 商家域名链接：证书未生效（sslStatus 非 VALID）先用 http，避免证书警告；
 * 商家后台路径固定 /merchant-admin，绝不指向总部/官网后台 /admin。 */
export function merchantDomainUrl(hostname: string, sslStatus?: string | null, path = "/"): string {
  const scheme = sslStatus === "VALID" ? "https" : "http";
  return `${scheme}://${hostname}${path}`;
}

export function serializeMerchant(merchant: any, sslStatus?: string | null): any {
  // 默认收款账号密文永不外发（商家本人与管理员接口同口径），
  // 只回显脱敏末四位；提现复用默认账号时在服务端复制密文。
  const { encryptedPayoutAccount: _encrypted, ...rest } = merchant;
  return {
    ...rest,
    payoutAccountMasked: merchant.payoutAccountLast4
      ? `****${merchant.payoutAccountLast4}`
      : null,
    scope: MERCHANT_SCOPE,
    sslStatus: sslStatus ?? null,
    backendUrl: merchant.hostname
      ? merchantDomainUrl(merchant.hostname, sslStatus, "/merchant-admin")
      : null,
    shopUrl: merchant.hostname ? merchantDomainUrl(merchant.hostname, sslStatus, "/") : null,
  };
}

/** 商家域名前缀自动生成：名称含可用 ASCII 时取其 slug，否则随机前缀。 */
export function deriveMerchantDomainPrefix(name: string): string {
  const slug = name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, 32)
    .replace(/-+$/g, "");
  if (/^[a-z][a-z0-9-]{2,31}$/.test(slug)) return slug;
  return `shop-${randomBytes(4).toString("hex")}`;
}

export interface MerchantShopInfo {
  shopTenantId: string;
  slug: string;
  hostname: string;
  domainSuffix: string;
  backendUrl: string;
}

/**
 * 自动配置商家独立后台（须在所在平台店铺租户事务内调用）：
 * 子租户（parent=平台店铺、无套餐/邀请码）+ 店主成员 + 品牌 + 主域名
 * （商家后缀池，默认 example.net）。成员/品牌为租户表，写入前把事务
 * GUC 切到新租户、写完切回平台店铺，保证 RLS 下同事务原子开通；
 * 域名只写数据库记录，不改 DNS、不签发证书（泛解析/通配符证书由总部
 * 另行落地，未落地时 sslStatus=PENDING 不虚构已生效）。
 */
export async function provisionMerchantShop(
  tx: Tx,
  input: {
    parentTenant: { id: string; hierarchyPath?: string | null; depth?: number | null };
    application: any;
    merchant: any;
    applicantEmail: string;
    wildcardSslReady?: boolean;
  },
): Promise<{ merchant: any; application: any; shop: MerchantShopInfo }> {
  const { parentTenant, applicantEmail } = input;
  let { application, merchant } = input;
  if (merchant.shopTenantId && merchant.hostname) {
    const existing = await tx.tenant.findUnique({ where: { id: merchant.shopTenantId } });
    if (existing) {
      return {
        merchant,
        application,
        shop: {
          shopTenantId: existing.id,
          slug: existing.slug,
          hostname: merchant.hostname,
          domainSuffix: merchant.domainSuffix ?? DEFAULT_MERCHANT_DOMAIN_SUFFIX,
          backendUrl: merchantDomainUrl(merchant.hostname, null, "/merchant-admin"),
        },
      };
    }
  }
  const suffix: string = application.domainSuffix ?? merchant.domainSuffix ?? DEFAULT_MERCHANT_DOMAIN_SUFFIX;
  const basePrefix: string = application.domainPrefix ?? deriveMerchantDomainPrefix(application.name);
  let prefix = basePrefix;
  let hostname = `${prefix}.${suffix}`;
  for (let attempt = 1; attempt <= 20; attempt += 1) {
    const [domainTaken, merchantTaken, applicationTaken] = await Promise.all([
      tx.tenantDomain.findUnique({ where: { hostname }, select: { id: true } }),
      tx.merchant.findFirst({ where: { hostname, id: { not: merchant.id } }, select: { id: true } }),
      tx.merchantApplication.findFirst({
        where: { hostname, id: { not: application.id } },
        select: { id: true },
      }),
    ]);
    if (!domainTaken && !merchantTaken && !applicationTaken) break;
    if (attempt === 20) throw conflict(`商家域名「${hostname}」已被占用，请换一个域名前缀`);
    prefix = `${basePrefix.slice(0, 28)}-${attempt + 1}`;
    hostname = `${prefix}.${suffix}`;
  }
  let slug = prefix;
  for (let attempt = 1; await tx.tenant.findUnique({ where: { slug }, select: { id: true } }); attempt += 1) {
    slug = attempt === 1 ? `${prefix}-online`.slice(0, 40) : `${prefix}-online-${attempt}`.slice(0, 40);
    if (attempt > 20) throw conflict("商家店铺标识已被占用，请换一个域名前缀");
  }
  const now = new Date();
  const frozen = merchant.status === "FROZEN";
  const shop = await tx.tenant.create({
    data: {
      slug,
      name: application.name,
      mode: "INDEPENDENT",
      parentTenantId: parentTenant.id,
      description: application.businessScope ?? null,
      hierarchyPath: "/",
      depth: (parentTenant.depth ?? 0) + 1,
      status: frozen ? "SUSPENDED" : "ACTIVE",
    },
  });
  const parentPath = parentTenant.hierarchyPath && parentTenant.hierarchyPath !== "/"
    ? parentTenant.hierarchyPath
    : `/${parentTenant.id}/`;
  await tx.tenant.update({
    where: { id: shop.id },
    data: { hierarchyPath: `${parentPath}${shop.id}/` },
  });
  await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${shop.id}, true)`;
  await tx.tenantMember.create({
    data: {
      tenantId: shop.id,
      userId: merchant.userId,
      email: applicantEmail,
      role: "OWNER",
      status: "ACTIVE",
      acceptedAt: now,
    },
  });
  await tx.tenantBrand.create({
    data: { tenantId: shop.id, brandName: application.name, template: "simple" },
  });
  await tx.tenantDomain.create({
    data: {
      tenantId: shop.id,
      hostname,
      domainType: "SYSTEM_SUBDOMAIN",
      verified: true,
      verifiedAt: now,
      verificationStatus: "VERIFIED",
      domainStatus: frozen ? "FROZEN" : "ACTIVE",
      frozenAt: frozen ? now : null,
      frozenReason: frozen ? "MERCHANT_FROZEN" : null,
      isPrimary: true,
      activatedAt: now,
      seoTitle: application.name,
      seoDescription: application.businessScope ?? null,
      // 开通时先记待配置，事务提交后由自动 SSL 实测回写真实状态：
      // 泛证书真实覆盖才 VALID，声明开关不作数，不虚报已生效。
      sslStatus: "PENDING",
      sslIssuer: null,
      sslLastCheckedAt: null,
      lastSslDetail: {
        mode: "wildcard",
        hostname,
        purpose: "MERCHANT",
        note: `等待自动 SSL 实测：*.${suffix} 泛解析与通配符证书实际生效后记为 VALID，见 docs/泛域名与自动SSL教程.md`,
      },
    },
  });
  await tx.auditLog.create({
    data: {
      tenantId: shop.id,
      actorType: "USER",
      actorId: merchant.userId,
      action: "merchant.shop_created",
      targetType: "MerchantApplication",
      targetId: application.id,
      detail: { hostname, merchantId: merchant.id, parentTenantId: parentTenant.id },
    },
  });
  await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${parentTenant.id}, true)`;
  merchant = await tx.merchant.update({
    where: { id: merchant.id },
    data: { shopTenantId: shop.id, hostname, domainSuffix: suffix },
  });
  if (application.domainPrefix !== prefix || application.hostname !== hostname || application.domainSuffix !== suffix) {
    application = await tx.merchantApplication.update({
      where: { id: application.id },
      data: { domainPrefix: prefix, domainSuffix: suffix, hostname },
    });
  }
  return {
    merchant,
    application,
    shop: {
      shopTenantId: shop.id,
      slug,
      hostname,
      domainSuffix: suffix,
      backendUrl: merchantDomainUrl(hostname, null, "/merchant-admin"),
    },
  };
}

export function serializeWithdrawal(withdrawal: any): any {
  const { encryptedPayoutAccount: _encrypted, ...rest } = withdrawal;
  const masked = `****${withdrawal.payoutAccountLast4}`;
  return {
    ...rest,
    payoutAccountMasked: masked,
    // 客户中心商家工作台字段别名（同一数据的两种命名，值保持一致）。
    method: withdrawal.payoutMethod,
    accountName: withdrawal.payoutAccountName,
    accountNoMasked: masked,
  };
}

/** 冻结商家：状态置 FROZEN、在售商品下架，并暂停独立店铺与商家域名。 */
export async function freezeMerchant(
  tx: Tx,
  tenantId: string,
  merchant: any,
  reason?: string,
): Promise<any> {
  const updated = await tx.merchant.update({
    where: { id: merchant.id },
    data: { status: "FROZEN", frozenReason: reason ?? merchant.frozenReason ?? null, frozenAt: new Date() },
  });
  await tx.product.updateMany({
    where: { tenantId, merchantId: merchant.id, status: "ACTIVE" },
    data: { status: "DRAFT" },
  });
  if (merchant.shopTenantId) {
    await tx.tenant.updateMany({
      where: { id: merchant.shopTenantId, status: "ACTIVE" },
      data: { status: "SUSPENDED" },
    });
    await tx.tenantDomain.updateMany({
      where: { tenantId: merchant.shopTenantId, domainStatus: "ACTIVE" },
      data: { domainStatus: "FROZEN", frozenAt: new Date(), frozenReason: "MERCHANT_FROZEN" },
    });
  }
  if (merchant.applicationId) {
    await tx.merchantApplication.updateMany({
      where: { id: merchant.applicationId, tenantId },
      data: { status: "FROZEN" },
    });
  }
  return updated;
}

export async function unfreezeMerchant(tx: Tx, tenantId: string, merchant: any): Promise<any> {
  const updated = await tx.merchant.update({
    where: { id: merchant.id },
    data: { status: "ACTIVE", frozenReason: null, frozenAt: null },
  });
  if (merchant.shopTenantId) {
    // 只恢复因商家冻结暂停的店铺/域名（frozenReason 标记），总部另行
    // 冻结的域名不被商家恢复擅自解冻。
    const marked = await tx.tenantDomain.updateMany({
      where: { tenantId: merchant.shopTenantId, domainStatus: "FROZEN", frozenReason: "MERCHANT_FROZEN" },
      data: { domainStatus: "ACTIVE", frozenAt: null, frozenReason: null },
    });
    if (marked.count > 0) {
      await tx.tenant.updateMany({
        where: { id: merchant.shopTenantId, status: "SUSPENDED" },
        data: { status: "ACTIVE" },
      });
    }
  }
  if (merchant.applicationId) {
    await tx.merchantApplication.updateMany({
      where: { id: merchant.applicationId, tenantId },
      data: { status: "APPROVED" },
    });
  }
  return updated;
}

/**
 * 审核商家入驻申请（须在所在平台店铺租户事务内调用）：
 * - APPROVED：同事务创建 Merchant（已存在则恢复/更新佣金率）并自动
 *   配置商家域名与独立后台（provisionMerchantShop，无套餐订阅）；
 *   reviewerUserId=null 表示未命中违禁词的自动通过（reviewMode=AUTO），
 *   人工审核传管理员 id（命中违禁词转人工时 reviewMode 保持 MANUAL）；
 * - FROZEN：同步冻结 Merchant、其商品与独立店铺/域名；
 * - REJECTED：释放预留的商家域名（改写失效主机名），可重新申请同前缀；
 * - REJECTED / PENDING：已建商家的申请不可直接拒绝/退回，须先冻结商家。
 */
export async function reviewMerchantApplication(
  tx: Tx,
  input: {
    tenantId: string;
    parentTenant?: { id: string; hierarchyPath?: string | null; depth?: number | null };
    application: any;
    status: "PENDING" | "APPROVED" | "REJECTED" | "FROZEN";
    reviewNote?: string;
    commissionRateBps?: number;
    reviewerUserId: string | null;
    applicantEmail?: string;
    wildcardSslReady?: boolean;
  },
): Promise<{ application: any; merchant: any | null; shop: MerchantShopInfo | null }> {
  const { tenantId, status, reviewNote, commissionRateBps, reviewerUserId } = input;
  let application = input.application;
  if (commissionRateBps !== undefined) calculateCommission(0, commissionRateBps);
  let merchant = application.userId
    ? await tx.merchant.findFirst({ where: { tenantId, userId: application.userId } })
    : null;
  let shop: MerchantShopInfo | null = null;

  if (status === "APPROVED") {
    if (!application.userId) {
      throw badRequest("该申请未绑定注册账号，无法开通商家工作台；请申请人登录后重新提交");
    }
    if (!merchant) {
      merchant = await tx.merchant.create({
        data: {
          tenantId,
          applicationId: application.id,
          userId: application.userId,
          name: application.name,
          contactName: application.contactName,
          contactEmail: application.contactEmail,
          contactPhone: application.contactPhone ?? null,
          businessScope: application.businessScope ?? null,
          status: "ACTIVE",
          commissionRateBps: commissionRateBps ?? DEFAULT_COMMISSION_RATE_BPS,
          approvedByUserId: reviewerUserId,
          approvedAt: new Date(),
        },
      });
    } else {
      const wasFrozen = merchant.status === "FROZEN";
      merchant = await tx.merchant.update({
        where: { id: merchant.id },
        data: {
          applicationId: merchant.applicationId ?? application.id,
          status: "ACTIVE",
          frozenReason: null,
          frozenAt: null,
          commissionRateBps: commissionRateBps ?? merchant.commissionRateBps,
          approvedByUserId: merchant.approvedByUserId ?? reviewerUserId,
          approvedAt: merchant.approvedAt ?? new Date(),
        },
      });
      if (wasFrozen && merchant.shopTenantId) {
        await unfreezeMerchant(tx, tenantId, { ...merchant, status: "FROZEN" });
        merchant = await tx.merchant.findFirst({ where: { id: merchant.id, tenantId } }) ?? merchant;
      }
    }
    const provisioned = await provisionMerchantShop(tx, {
      parentTenant: input.parentTenant ?? { id: tenantId },
      application,
      merchant,
      applicantEmail: input.applicantEmail ?? application.contactEmail,
      wildcardSslReady: input.wildcardSslReady,
    });
    merchant = provisioned.merchant;
    application = provisioned.application;
    shop = provisioned.shop;
  } else if (status === "FROZEN") {
    if (merchant && merchant.status !== "FROZEN") {
      merchant = await freezeMerchant(tx, tenantId, merchant, reviewNote);
    }
  } else if (merchant) {
    throw conflict(
      status === "REJECTED"
        ? "该申请已开通商家，不能直接拒绝；请先冻结商家"
        : "该申请已开通商家，不能退回待审核；请通过冻结/恢复管理商家状态",
    );
  }

  const releaseHostname = status === "REJECTED"
    && application.hostname
    && !String(application.hostname).includes(".released.");
  const updatedApplication = await tx.merchantApplication.update({
    where: { id: application.id },
    data: {
      status,
      reviewNote: reviewNote ?? application.reviewNote ?? null,
      reviewedByUserId: reviewerUserId,
      reviewedAt: new Date(),
      ...(releaseHostname
        ? { hostname: `${application.hostname}.released.${application.id}` }
        : {}),
    },
  });
  return { application: updatedApplication, merchant, shop };
}

/**
 * 为商家生成结算单：扫描已付款订单中归属该商家的明细，按订单聚合。
 * 已生成过的订单跳过（唯一约束兜底）；指定 orderId 时只处理该订单，
 * 无可结算明细或订单未付款时明确报错，不生成零额结算。
 */
export async function generateMerchantSettlements(
  tx: Tx,
  input: { tenantId: string; merchant: any; orderId?: string },
): Promise<{ created: any[]; skippedOrderIds: string[] }> {
  const { tenantId, merchant, orderId } = input;
  const items = await tx.orderItem.findMany({
    where: merchantOrderItemWhere(tenantId, merchant.id),
    orderBy: { createdAt: "asc" },
    take: 5000,
  });
  const orderIds = [...new Set(items.map((item: any) => item.orderId as string))];
  const orders = orderIds.length
    ? await tx.order.findMany({ where: { tenantId, id: { in: orderIds } } })
    : [];
  const orderById = new Map<string, any>(orders.map((order: any) => [order.id, order]));

  if (orderId) {
    const order = orderById.get(orderId);
    if (!order) throw badRequest("该订单不存在或不含此商家的商品");
    if (!SETTLEABLE_ORDER_STATUSES.includes(order.status)) {
      throw badRequest(`订单状态为 ${order.status}，未付款/已退款订单不可结算`);
    }
  }

  const existing = await tx.merchantSettlement.findMany({
    where: { tenantId, merchantId: merchant.id },
    select: { orderId: true },
  });
  const settledOrderIds = new Set(existing.map((row: any) => row.orderId as string));

  const byOrder = new Map<string, any[]>();
  for (const item of items) {
    if (orderId && item.orderId !== orderId) continue;
    const order = orderById.get(item.orderId);
    if (!order || !SETTLEABLE_ORDER_STATUSES.includes(order.status)) continue;
    byOrder.set(item.orderId, [...(byOrder.get(item.orderId) ?? []), item]);
  }

  const created: any[] = [];
  const skippedOrderIds: string[] = [];
  for (const [currentOrderId, orderItems] of byOrder) {
    if (settledOrderIds.has(currentOrderId)) {
      skippedOrderIds.push(currentOrderId);
      continue;
    }
    const order = orderById.get(currentOrderId);
    const grossMinor = orderItems.reduce((sum: number, item: any) => sum + item.lineTotalMinor, 0);
    const calc = calculateCommission(grossMinor, merchant.commissionRateBps);
    created.push(
      await tx.merchantSettlement.create({
        data: {
          tenantId,
          merchantId: merchant.id,
          orderId: currentOrderId,
          orderNo: order.orderNo,
          grossMinor: calc.grossMinor,
          commissionRateBps: calc.commissionRateBps,
          commissionMinor: calc.commissionMinor,
          netMinor: calc.netMinor,
          currency: order.currency,
          itemCount: orderItems.reduce((sum: number, item: any) => sum + item.quantity, 0),
          status: "PENDING",
        },
      }),
    );
  }
  if (orderId && created.length === 0 && skippedOrderIds.length === 0) {
    throw badRequest("该订单没有可结算的商家明细");
  }
  return { created, skippedOrderIds };
}
