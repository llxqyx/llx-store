import { randomBytes } from "node:crypto";
import type { Prisma, PrismaClient, Tenant } from "@prisma/client";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  assertCsrf,
  hashPassword,
  normalizeEmail,
  requirePlatformPermission,
  requireUser,
  writePlatformAudit,
  writeTenantAudit,
  type AuthContext,
} from "../auth.js";
import {
  APPLICATION_TTL_HOURS,
  DEFAULT_STORE_PLANS,
  addCycle,
  assertRefundWithinPaid,
  assertStorePrefix,
  buildHierarchyPath,
  canManageStoreSubscription,
  canViewSubtreeStats,
  collectDescendants,
  decideApplicationReplay,
  decidePaymentConfirmation,
  dueReminders,
  graceEndsAt,
  hasFeature,
  isDirectChildPath,
  pendingChangeDue,
  planDowngrade,
  priceForPlan,
  reminderDedupeKey,
  reminderSchedule,
  renewalPeriod,
  stripSensitiveFields,
  subscriptionOrderAmountMinor,
  subscriptionStateAt,
  summarizeSubtreeStats,
  withinLimit,
  type BillingCycle,
  type StorePlanLike,
  type SubtreeStoreStat,
} from "../commercial-service.js";
import type { ApiConfig } from "../config.js";
import { withPlatformTransaction, withTenantTransaction, withUserTransaction } from "../db.js";
import { buildDomainPoolConfig, effectivePolicy, selectSystemDomainSuffix } from "../domain-service.js";
import { applyAutoDomainSslForShop } from "../domain-ssl-service.js";
import { loadSuffixOptions, serializeSuffixOption } from "../domain-suffixes.js";
import {
  buildUserAvatarObjectKey,
  createUploadUrl,
  normalizeContentType,
  sanitizeFilename,
  useLocalStorage,
  validateUpload,
} from "../storage-service.js";
import { finalizeUserAvatarAsset } from "../storage-finalize.js";
import { resolveTenant } from "../tenant.js";
import { AppError, badRequest, conflict, notFound } from "../errors.js";
import { merchantShopTenantIds, storeSwitchAccess, tenantKind } from "../store-access.js";

/**
 * 商业模式中心：套餐 / 申请开店 / 平台订阅订单 / 续费升级降级 / 到期扫描 /
 * 下级只读脱敏统计 / 总部总览。
 *
 * 边界（刻意如此，勿放宽）：
 * - 支付确认仅平台管理员（platform.tenants.manage）人工确认，或未来真实渠道
 *   回调接入同一幂等逻辑；本实现不虚构任何支付渠道协议/签名/回调格式。
 * - 上级对下级只有 GET 脱敏聚合统计，没有任何下级写接口；下级店铺的商品、
 *   订单、客户、设置只能由下级自身成员或总部操作。
 * - seed 套餐价为建议价（PENDING_CONFIRMATION），总部确认前不作已定价承诺。
 */

const idParam = z.object({ id: z.string().min(1).max(128) });
const tenantIdParam = z.object({ tenantId: z.string().min(1).max(128) });
const cycleSchema = z.enum(["MONTHLY", "YEARLY"]);
const planCodeSchema = z.string().trim().toLowerCase().min(2).max(32).regex(/^[a-z][a-z0-9_-]*$/);

function serializePlan(plan: StorePlanLike & { id?: string }) {
  return {
    id: plan.id,
    code: plan.code,
    name: plan.name,
    description: plan.description ?? null,
    monthlyPriceMinor: plan.monthlyPriceMinor,
    yearlyPriceMinor: plan.yearlyPriceMinor,
    currency: plan.currency ?? "CNY",
    priceStatus: plan.priceStatus,
    priceNote:
      plan.priceStatus === "PENDING_CONFIRMATION" ? "建议价，待总部确认" : "总部已确认价格",
    features: plan.features,
    sortOrder: plan.sortOrder ?? 0,
    active: plan.active ?? true,
  };
}

function serializeApplication<T extends Record<string, unknown>>(application: T) {
  return stripSensitiveFields(application);
}

function serializeOrder<T extends Record<string, unknown>>(order: T) {
  return stripSensitiveFields(order);
}

function createOrderNo(): string {
  const date = new Date().toISOString().slice(0, 10).replaceAll("-", "");
  return `SUB${date}${randomBytes(6).toString("hex").toUpperCase()}`;
}

function createInviteCode(): string {
  return randomBytes(5).toString("hex").toUpperCase();
}

function idempotencyKeyOf(req: FastifyRequest, bodyKey?: string): string {
  const header = req.headers["idempotency-key"];
  const key = bodyKey ?? (typeof header === "string" ? header : undefined);
  if (!key || key.length < 8 || key.length > 128) {
    throw badRequest("必须提供 8 到 128 个字符的 Idempotency-Key（请求头或 idempotencyKey 字段）");
  }
  return key;
}

export function registerCommercialCenterRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  config: ApiConfig,
  // llx_platform 独立 client：仅供已通过 requirePlatform 校验的总部路径、
  // 邀请/下级统计的窄 select 跨租户读使用；租户/用户路径禁止借用。
  platformPrisma: PrismaClient = prisma,
): void {
  async function loadPlan(code: string): Promise<StorePlanLike & { id: string }> {
    let plan = await prisma.storePlan.findUnique({ where: { code } });
    if (!plan) {
      const seed = DEFAULT_STORE_PLANS.find((item) => item.code === code);
      if (!seed) throw notFound("套餐不存在");
      // 迁移未 seed 的开发库兜底：按建议价建档，仍为待确认。
      plan = await prisma.storePlan.create({
        data: {
          code: seed.code,
          name: seed.name,
          description: seed.description,
          monthlyPriceMinor: seed.monthlyPriceMinor,
          yearlyPriceMinor: seed.yearlyPriceMinor,
          currency: seed.currency ?? "CNY",
          priceStatus: "PENDING_CONFIRMATION",
          features: seed.features as Prisma.InputJsonValue,
          sortOrder: seed.sortOrder ?? 0,
          active: true,
        },
      });
    }
    if (!plan.active) throw badRequest("该套餐已停用");
    return { ...plan, features: plan.features as StorePlanLike["features"] };
  }

  async function memberOf(tenantId: string, userId: string) {
    return withTenantTransaction(prisma, tenantId, (tx) =>
      tx.tenantMember.findFirst({
        where: { tenantId, userId, status: "ACTIVE" },
        select: { id: true, role: true, status: true },
      }),
    );
  }

  /** 店铺订阅写操作：仅本店 OWNER/ADMIN（平台管理员走 /platform/* 接口）。 */
  async function requireStoreManager(tenantId: string, auth: AuthContext): Promise<Tenant> {
    const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant) throw notFound("店铺不存在");
    const member = await memberOf(tenantId, auth.user.id);
    if (!member || !canManageStoreSubscription(member.role, member.status)) {
      throw new AppError(403, "FORBIDDEN", "只有本店店主或管理员可以操作订阅");
    }
    return tenant;
  }

  function requirePlatform(auth: AuthContext, write: boolean): void {
    requirePlatformPermission(auth, write ? "platform.tenants.manage" : "platform.tenants.read");
  }

  async function domainSuffixAndReserved() {
    const row = await prisma.domainPolicy.findUnique({ where: { id: 1 } }).catch(() => null);
    const policy = effectivePolicy(row, config.domainSystemSuffix);
    if (!policy.allowSystemSubdomain) throw badRequest("总部已关闭系统二级域名分配，暂不能申请开店");
    const suffixOptions = await loadSuffixOptions(prisma, policy.systemDomainSuffix);
    return { suffixOptions, reserved: policy.reservedWords };
  }

  /* ---------------- 套餐 ---------------- */

  app.get("/v1/commercial/plans", async () => {
    const plans = await prisma.storePlan.findMany({
      where: { active: true },
      orderBy: [{ sortOrder: "asc" }, { monthlyPriceMinor: "asc" }],
    });
    const list = plans.length
      ? plans.map((plan) => serializePlan({ ...plan, features: plan.features as StorePlanLike["features"] }))
      : DEFAULT_STORE_PLANS.map(serializePlan);
    return { plans: list };
  });

  app.put("/v1/commercial/platform/plans/:code", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    requirePlatform(auth, true);
    const { code } = z.object({ code: planCodeSchema }).parse(req.params);
    const body = z
      .object({
        name: z.string().trim().min(1).max(80).optional(),
        description: z.string().trim().max(500).nullable().optional(),
        monthlyPriceMinor: z.number().int().min(0).max(100_000_000).optional(),
        yearlyPriceMinor: z.number().int().min(0).max(1_000_000_000).optional(),
        priceStatus: z.enum(["PENDING_CONFIRMATION", "CONFIRMED"]).optional(),
        features: z.record(z.string(), z.union([z.number(), z.boolean()])).optional(),
        sortOrder: z.number().int().min(0).max(10_000).optional(),
        active: z.boolean().optional(),
      })
      .refine((value) => Object.keys(value).length > 0, "至少提供一项配置")
      .parse(req.body);
    const existing = await loadPlan(code).catch(async (error) => {
      // 停用套餐也要能重新启用：loadPlan 对 inactive 抛错时直接查库。
      const row = await prisma.storePlan.findUnique({ where: { code } });
      if (!row) throw error;
      return { ...row, features: row.features as StorePlanLike["features"] };
    });
    const updated = await platformPrisma.storePlan.update({
      where: { code },
      data: {
        ...body,
        features: body.features
          ? ({ ...(existing.features as Record<string, unknown>), ...body.features } as Prisma.InputJsonValue)
          : undefined,
      },
    });
    await writePlatformAudit(platformPrisma, auth.user.id, "commercial.plan_updated", "StorePlan", updated.id, {
      code,
      priceStatus: updated.priceStatus,
      monthlyPriceMinor: updated.monthlyPriceMinor,
      yearlyPriceMinor: updated.yearlyPriceMinor,
    });
    return { plan: serializePlan({ ...updated, features: updated.features as StorePlanLike["features"] }) };
  });

  /* ---------------- 可选域名后缀（客户申请页选择） ---------------- */

  app.get("/v1/commercial/domain-suffixes", async (req) => {
    await requireUser(req, prisma);
    const { suffixOptions } = await domainSuffixAndReserved();
    const merchantSuffixOptions = await loadSuffixOptions(
      prisma, config.domainMerchantSuffix ?? "example.net", "MERCHANT",
    );
    return {
      // suffixes=分站后缀池（默认 example.com）；merchantSuffixes=商家
      // 后缀池（默认 example.net），两池互不可选。
      suffixes: suffixOptions.filter((item) => item.enabled).map(serializeSuffixOption),
      merchantSuffixes: merchantSuffixOptions.filter((item) => item.enabled).map(serializeSuffixOption),
      // 自动解析配置预览所需：接入指向与 BLOCKED 说明（不含任何密钥）。
      cnameTarget: config.domainCnameTarget ?? null,
      allocationNote: "先付款后开通：提交申请只预留域名并生成付款订单，付款经总部确认后才开通分站并分配域名。开通后系统自动配置 HTTPS 证书，证书状态可在后台域名管理查看。",
    };
  });

  /* ---------------- 分站头像直接上传（不接受图片链接） ---------------- */

  app.post(
    "/v1/commercial/my/store-avatar/uploads",
    { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
    async (req) => {
      const auth = await requireUser(req, prisma);
      assertCsrf(req, auth);
      const body = z
        .object({
          filename: z.string().trim().min(1).max(255),
          contentType: z.string().trim().min(1).max(120),
          sizeBytes: z.number().int().positive().max(5 * 1024 * 1024, "头像不能超过 5 MB"),
        })
        .strict()
        .parse(req.body);
      const contentType = normalizeContentType(body.contentType);
      validateUpload({
        kind: "IMAGE",
        filename: body.filename,
        contentType,
        sizeBytes: body.sizeBytes,
        visibility: "PUBLIC",
      });
      const filename = sanitizeFilename(body.filename);
      const asset = await withUserTransaction(prisma, auth.user.id, (tx) =>
        tx.userAvatarAsset.create({
          data: {
            userId: auth.user.id,
            status: "PENDING",
            bucket: useLocalStorage(config) ? "local-storage" : config.s3Bucket,
            objectKey: buildUserAvatarObjectKey({ userId: auth.user.id, filename }),
            originalName: filename,
            contentType,
            sizeBytes: body.sizeBytes,
          },
        }),
      );
      const uploadUrl = await createUploadUrl(config, asset);
      return { asset: { id: asset.id }, uploadUrl, method: "PUT", expiresInSeconds: 900 };
    },
  );

  app.post(
    "/v1/commercial/my/store-avatar/complete",
    { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
    async (req) => {
      const auth = await requireUser(req, prisma);
      assertCsrf(req, auth);
      const body = z.object({ assetId: z.string().min(1).max(128) }).strict().parse(req.body);
      const asset = await withUserTransaction(prisma, auth.user.id, (tx) =>
        tx.userAvatarAsset.findFirst({ where: { id: body.assetId, userId: auth.user.id } }),
      );
      if (!asset) throw notFound("头像文件不存在");
      const finalized = await finalizeUserAvatarAsset(prisma, config, asset);
      if (!finalized.publicUrl) throw badRequest("头像上传未完成，请重新上传");
      return { assetId: finalized.id, publicUrl: finalized.publicUrl };
    },
  );

  /* ---------------- 域名前缀可用性（申请页实时检查） ---------------- */

  app.get("/v1/commercial/prefix-availability", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req) => {
    await requireUser(req, prisma);
    const query = z
      .object({
        prefix: z.string().trim().min(1).max(32),
        suffix: z.string().trim().min(1).max(253).optional(),
        purpose: z.enum(["BRANCH", "MERCHANT"]).default("BRANCH"),
      })
      .parse(req.query);
    const { suffixOptions, reserved } = await domainSuffixAndReserved();
    const pool = query.purpose === "MERCHANT"
      ? await loadSuffixOptions(prisma, config.domainMerchantSuffix ?? "example.net", "MERCHANT")
      : suffixOptions;
    let suffix: string;
    try {
      suffix = selectSystemDomainSuffix(
        query.suffix, pool,
        query.purpose === "MERCHANT" ? config.domainMerchantSuffix ?? "example.net" : undefined,
        query.purpose,
      );
    } catch (error) {
      return {
        prefix: query.prefix.trim().toLowerCase(),
        suffix: query.suffix ?? null,
        hostname: null,
        available: false,
        reason: error instanceof Error ? error.message : "域名后缀不可选",
      };
    }
    let prefix: string;
    try {
      prefix = assertStorePrefix(query.prefix, reserved);
    } catch (error) {
      return {
        prefix: query.prefix.trim().toLowerCase(),
        suffix,
        hostname: null,
        available: false,
        reason: error instanceof Error ? error.message : "域名前缀格式不正确",
      };
    }
    const hostname = `${prefix}.${suffix}`;
    // 与提交申请相同的占用判定：以完整域名为准，同前缀不同后缀可并存；
    // 只回可用/不可用，不回占用者任何信息。
    const [domainTaken, reservedApp] = await Promise.all([
      prisma.tenantDomain.findUnique({ where: { hostname }, select: { id: true } }),
      platformPrisma.storeApplication.findUnique({
        where: { hostname },
        select: { status: true, expiresAt: true },
      }),
    ]);
    if (domainTaken) {
      return { prefix, suffix, hostname, available: false, reason: "该域名已被占用，请换一个前缀或后缀" };
    }
    if (query.purpose === "MERCHANT") {
      const tenant = await resolveTenant(req, prisma, config).catch(() => null);
      if (tenant) {
        const taken = await withTenantTransaction(prisma, tenant.id, async (tx) => {
          const [merchant, application] = await Promise.all([
            tx.merchant.findFirst({ where: { hostname }, select: { id: true } }),
            tx.merchantApplication.findFirst({ where: { hostname }, select: { id: true } }),
          ]);
          return Boolean(merchant || application);
        }).catch(() => false);
        if (taken) {
          return { prefix, suffix, hostname, available: false, reason: "该域名已被占用，请换一个前缀或后缀" };
        }
      }
    }
    if (reservedApp) {
      const releasable =
        reservedApp.status === "EXPIRED"
        || reservedApp.status === "CANCELLED"
        || reservedApp.status === "REJECTED"
        || (reservedApp.status === "PENDING_PAYMENT" && reservedApp.expiresAt <= new Date());
      if (!releasable) {
        return { prefix, suffix, hostname, available: false, reason: "该域名已被预留，请换一个前缀或后缀" };
      }
    }
    return { prefix, suffix, hostname, available: true, reason: null };
  });

  /* ---------------- 申请开店 ---------------- */

  app.post("/v1/commercial/applications", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req, reply) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const body = z
      .object({
        storeName: z.string().trim().min(1).max(80),
        prefix: z.string().trim().min(3).max(32),
        // 客户从后台启用列表中选择的后缀；未传用默认后缀。
        domainSuffix: z.string().trim().min(1).max(253).optional(),
        intro: z.string().trim().max(1000).optional(),
        // 头像只接受本人直传资产 id，不接受图片链接（strict 拒绝 avatarUrl 等未知字段）。
        avatarAssetId: z.string().trim().min(1).max(128).optional(),
        planCode: planCodeSchema,
        billingCycle: cycleSchema,
        inviteCode: z.string().trim().min(4).max(32).optional(),
        // 站点设置：站名即 storeName；SEO 开通时写入主域名。
        seoTitle: z.string().trim().max(120).optional(),
        seoDescription: z.string().trim().max(300).optional(),
        seoKeywords: z.string().trim().max(300).optional(),
        // 分站后台管理员账号（可选，成对填写）：开通时建号并设为店主，
        // 密码只存 Argon2id 哈希、永不回显；不填则申请人为店主。
        adminEmail: z.string().trim().email().max(254).optional(),
        adminPassword: z.string().min(10).max(128).optional(),
        idempotencyKey: z.string().min(8).max(128).optional(),
      })
      .strict()
      .parse(req.body);
    const idempotencyKey = idempotencyKeyOf(req, body.idempotencyKey);
    const { suffixOptions, reserved } = await domainSuffixAndReserved();
    // 提交校验：所选后缀必须仍在后台启用列表中（停用/删除/伪造一律拒绝）。
    const suffix = selectSystemDomainSuffix(body.domainSuffix, suffixOptions);
    const prefix = assertStorePrefix(body.prefix, reserved);
    const hostname = `${prefix}.${suffix}`;
    // 头像资产必须本人上传且已完成校验（READY），公开地址由服务端派生。
    let avatarUrl: string | undefined;
    if (body.avatarAssetId) {
      const asset = await withUserTransaction(prisma, auth.user.id, (tx) =>
        tx.userAvatarAsset.findFirst({
          where: { id: body.avatarAssetId, userId: auth.user.id },
          select: { id: true, status: true, publicUrl: true },
        }),
      );
      if (!asset || asset.status !== "READY" || !asset.publicUrl) {
        throw badRequest("头像图片未上传完成，请重新上传后再提交");
      }
      avatarUrl = asset.publicUrl;
    }
    if ((body.adminEmail && !body.adminPassword) || (!body.adminEmail && body.adminPassword)) {
      throw badRequest("分站后台管理员邮箱与密码需成对填写，或都不填（用当前账号登录分站后台）");
    }
    const adminEmail = body.adminEmail ? normalizeEmail(body.adminEmail) : undefined;
    if (adminEmail && adminEmail !== normalizeEmail(auth.user.email)) {
      const existingAdmin = await prisma.user.findUnique({ where: { email: adminEmail }, select: { id: true } });
      if (existingAdmin) throw conflict("该管理员邮箱已被注册，请换一个邮箱，或不填并用当前账号登录分站后台");
    }
    const adminPasswordHash = body.adminPassword ? await hashPassword(body.adminPassword) : undefined;
    const plan = await loadPlan(body.planCode);

    const replay = await withUserTransaction(prisma, auth.user.id, (tx) =>
      tx.storeApplication.findUnique({
        where: { userId_idempotencyKey: { userId: auth.user.id, idempotencyKey } },
        include: { orders: { orderBy: { createdAt: "desc" }, take: 1 } },
      }),
    );
    if (replay) {
      decideApplicationReplay(replay, {
        prefix,
        planCode: body.planCode,
        billingCycle: body.billingCycle,
        storeName: body.storeName,
        hostname,
      });
      const { orders, ...application } = replay;
      return reply.code(200).send({
        application: serializeApplication(application),
        order: orders[0] ? serializeOrder(orders[0]) : null,
        domainConfig: buildDomainPoolConfig({ prefix, suffix, cnameTarget: config.domainCnameTarget ?? null }),
        replayed: true,
      });
    }

    let parent: Tenant | null = null;
    if (body.inviteCode) {
      parent = await prisma.tenant.findUnique({ where: { inviteCode: body.inviteCode.toUpperCase() } });
      if (!parent || parent.status !== "ACTIVE") throw badRequest("邀请码无效或上级店铺未启用");
      // 跨租户窄读：仅取上级 planCode 判断套餐特性，走平台 client。
      const parentSub = await platformPrisma.storeSubscription.findUnique({
        where: { tenantId: parent.id },
        select: { planCode: true },
      });
      if (parentSub) {
        const parentPlan = await loadPlan(parentSub.planCode);
        const features = parentPlan.features as Record<string, unknown>;
        if (!hasFeature(features, "subStores")) {
          throw badRequest("上级店铺当前套餐不支持开通下级店铺");
        }
        const childCount = await prisma.tenant.count({ where: { parentTenantId: parent.id } });
        if (!withinLimit(features, "maxChildStores", childCount)) {
          throw badRequest("上级店铺下级店铺数量已达套餐上限");
        }
      }
    }

    // hostname 全局判定是普通用户触发的平台窄读（B-U 分类，见
    // docs/StoreApplication隔离整改报告.md）：本人 RLS 策略下 llx_app
    // 看不到他人预留行，故走 llx_platform 独立 client 且只取
    // id/status/expiresAt 三列，行内容不回显、只回冲突文案。
    const releaseNow = new Date();
    const [domainTaken, reservedApp] = await Promise.all([
      prisma.tenantDomain.findUnique({ where: { hostname }, select: { id: true } }),
      platformPrisma.storeApplication.findUnique({
        where: { hostname },
        select: { id: true, status: true, expiresAt: true },
      }),
    ]);
    if (domainTaken) throw conflict(`域名「${hostname}」已被占用，请换一个前缀或后缀`);
    if (reservedApp) {
      // 可释放状态显式枚举：EXPIRED/CANCELLED/REJECTED，或待付且已过期。
      // APPROVED（已建店）永不释放，未过期 PENDING_PAYMENT 不可抢占。
      const releasable =
        reservedApp.status === "EXPIRED" ||
        reservedApp.status === "CANCELLED" ||
        reservedApp.status === "REJECTED" ||
        (reservedApp.status === "PENDING_PAYMENT" && reservedApp.expiresAt <= releaseNow);
      if (!releasable) throw conflict(`域名「${hostname}」已被预留，请换一个前缀或后缀`);
      // 条件更新防 TOCTOU：where 固定原 hostname 且状态仍可释放，
      // 并发双请求抢同一失效预留时仅一方 count=1，另一方按冲突拒绝；
      // 读后状态变为 APPROVED/未过期待付时 count=0，绝不改写他人行。
      // 非待付行只改 hostname、不回写 status，避免状态回退。
      // 释放与平台审计同事务，原子落库。
      const releasedCount = await withPlatformTransaction(platformPrisma, async (tx) => {
        const released = await tx.storeApplication.updateMany({
          where: {
            id: reservedApp.id,
            hostname,
            OR: [
              { status: { in: ["EXPIRED", "CANCELLED", "REJECTED"] } },
              { status: "PENDING_PAYMENT", expiresAt: { lte: releaseNow } },
            ],
          },
          data:
            reservedApp.status === "PENDING_PAYMENT"
              ? { status: "EXPIRED", hostname: `${hostname}.released.${reservedApp.id}` }
              : { hostname: `${hostname}.released.${reservedApp.id}` },
        });
        if (released.count === 1) {
          await tx.platformAuditLog.create({
            data: {
              actorType: "USER",
              actorId: auth.user.id,
              action: "commercial.application_hostname_released",
              targetType: "StoreApplication",
              targetId: reservedApp.id,
              detail: { hostname, prefix, previousStatus: reservedApp.status },
            },
          });
        }
        return released.count;
      });
      if (releasedCount !== 1) {
        throw conflict(`域名「${hostname}」已被预留，请换一个前缀或后缀`);
      }
    }

    const expiresAt = new Date(Date.now() + APPLICATION_TTL_HOURS * 3_600_000);
    let result;
    try {
      result = await withUserTransaction(prisma, auth.user.id, async (tx) => {
        const application = await tx.storeApplication.create({
          data: {
            userId: auth.user.id,
            storeName: body.storeName,
            prefix,
            domainSuffix: suffix,
            hostname,
            intro: body.intro,
            seoTitle: body.seoTitle,
            seoDescription: body.seoDescription,
            seoKeywords: body.seoKeywords,
            adminEmail,
            adminPasswordHash,
            avatarAssetId: body.avatarAssetId,
            avatarUrl,
            planCode: body.planCode,
            billingCycle: body.billingCycle,
            // 邀请码仅用于上方校验上级店铺，落库只存 parentTenantId，
            // 不保存邀请码明文（列已由前向迁移删除）。
            parentTenantId: parent?.id,
            status: "PENDING_PAYMENT",
            expiresAt,
            idempotencyKey,
          },
        });
        const order = await tx.platformSubscriptionOrder.create({
          data: {
            orderNo: createOrderNo(),
            userId: auth.user.id,
            applicationId: application.id,
            type: "NEW",
            planCode: body.planCode,
            cycle: body.billingCycle,
            amountMinor: priceForPlan(plan, body.billingCycle),
            currency: plan.currency ?? "CNY",
            status: "PENDING",
            idempotencyKey: `${idempotencyKey}:order`,
            expiresAt,
            meta: { priceStatus: plan.priceStatus, hostname },
          },
        });
        return { application, order };
      });
    } catch (error) {
      // 并发抢同一 hostname（或同用户同幂等键双提交）由唯一键兜底：
      // 本人幂等行已落库则回放，否则统一冲突文案，不泄露占用者信息，
      // 也不把 P2002 暴露为 500。
      if ((error as { code?: string }).code === "P2002") {
        const replayed = await withUserTransaction(prisma, auth.user.id, (tx) =>
          tx.storeApplication.findUnique({
            where: { userId_idempotencyKey: { userId: auth.user.id, idempotencyKey } },
            include: { orders: { orderBy: { createdAt: "desc" }, take: 1 } },
          }),
        );
        if (replayed) {
          decideApplicationReplay(replayed, {
            prefix,
            planCode: body.planCode,
            billingCycle: body.billingCycle,
            storeName: body.storeName,
          });
          const { orders, ...application } = replayed;
          return reply.code(200).send({
            application: serializeApplication(application),
            order: orders[0] ? serializeOrder(orders[0]) : null,
            replayed: true,
          });
        }
        throw conflict(`域名「${hostname}」已被占用或预留，请换一个前缀或后缀`);
      }
      throw error;
    }
    return reply.code(201).send({
      application: serializeApplication(result.application),
      order: serializeOrder(result.order),
      domainConfig: buildDomainPoolConfig({ prefix, suffix, cnameTarget: config.domainCnameTarget ?? null }),
      paymentNote: "订单待总部确认收款后开通店铺；未接入任何虚构支付渠道，请按总部公布的收款方式付款并联系总部确认。",
    });
  });

  app.get("/v1/commercial/my/applications", async (req) => {
    const auth = await requireUser(req, prisma);
    const applications = await withUserTransaction(prisma, auth.user.id, (tx) =>
      tx.storeApplication.findMany({
        where: { userId: auth.user.id },
        orderBy: { createdAt: "desc" },
        take: 100,
        include: { orders: { orderBy: { createdAt: "desc" }, take: 1 } },
      }),
    );
    return {
      applications: applications.map(({ orders, ...application }) => ({
        ...serializeApplication(application),
        latestOrder: orders[0] ? serializeOrder(orders[0]) : null,
      })),
    };
  });

  app.post("/v1/commercial/my/applications/:id/cancel", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const { id } = idParam.parse(req.params);
    // 预读与更新同入用户事务（B-U 本人策略）；保留 userId 手写过滤双保险，
    // 非本人 id 在 RLS 下不可见、返回 404 不泄露存在性。并发确认付款时
    // 本人 UPDATE 策略 USING 仅放行 PENDING_PAYMENT 行，已建店行不可取消。
    const updated = await withUserTransaction(prisma, auth.user.id, async (tx) => {
      const application = await tx.storeApplication.findFirst({
        where: { id, userId: auth.user.id },
      });
      if (!application) throw notFound("申请不存在");
      if (application.status !== "PENDING_PAYMENT") throw badRequest("只有待付款申请可以取消");
      await tx.platformSubscriptionOrder.updateMany({
        where: { applicationId: id, status: "PENDING" },
        data: { status: "CANCELLED" },
      });
      const cancelled = await tx.storeApplication.updateMany({
        where: { id, userId: auth.user.id, status: "PENDING_PAYMENT", hostname: application.hostname },
        data: { status: "CANCELLED", hostname: `${application.hostname}.released.${application.id}` },
      });
      if (cancelled.count !== 1) throw badRequest("申请状态已变更，不能取消");
      const row = await tx.storeApplication.findFirst({ where: { id, userId: auth.user.id } });
      if (!row) throw notFound("申请不存在");
      return row;
    });
    return { application: serializeApplication(updated) };
  });

  /* ---------------- 我的店铺（成员关系切换信息） ---------------- */

  app.get("/v1/commercial/my/stores", async (req) => {
    const auth = await requireUser(req, prisma);
    // TenantMember_self_read 与 StoreSubscription 成员视图策略：同一用户
    // 事务内设置 current_user_id，只能读到本人成员关系及其店铺订阅。
    const { members, subscriptions } = await withUserTransaction(prisma, auth.user.id, async (tx) => {
      const memberRows = await tx.tenantMember.findMany({
        where: { userId: auth.user.id, status: "ACTIVE" },
        select: { tenantId: true, role: true, status: true },
        take: 200,
      });
      const subscriptionRows = await tx.storeSubscription.findMany({
        where: { tenantId: { in: memberRows.map((member) => member.tenantId) } },
      });
      return { members: memberRows, subscriptions: subscriptionRows };
    });
    const tenantIds = members.map((member) => member.tenantId);
    const [tenants, domains] = await Promise.all([
      prisma.tenant.findMany({ where: { id: { in: tenantIds } }, select: { id: true, name: true, slug: true, description: true, avatarUrl: true, status: true, parentTenantId: true, depth: true, inviteCode: true, merchantShop: { select: { id: true } }, storeSubscription: { select: { id: true } } } }),
      prisma.tenantDomain.findMany({
        where: { tenantId: { in: tenantIds }, isPrimary: true },
        select: { tenantId: true, hostname: true, domainStatus: true, sslStatus: true },
      }),
    ]);
    const merchantShopIds = await merchantShopTenantIds(platformPrisma, tenantIds);
    const subByTenant = new Map(subscriptions.map((sub) => [sub.tenantId, sub]));
    const domainByTenant = new Map(domains.map((domain) => [domain.tenantId, domain]));
    const roleByTenant = new Map(members.map((member) => [member.tenantId, member.role]));
    return {
      // 商家独立店铺不是分站：商业中心只列主站与真分站，商家在商家后台经营。
      stores: tenants
        .filter((tenant) => tenantKind({ isMerchantShop: Boolean(tenant.merchantShop) || merchantShopIds.has(tenant.id), parentTenantId: tenant.parentTenantId, hasSubscription: Boolean(tenant.storeSubscription) }) !== "MERCHANT")
        .map((tenant) => {
        const role = roleByTenant.get(tenant.id);
        const sub = subByTenant.get(tenant.id);
        return {
          tenantId: tenant.id,
          name: tenant.name,
          slug: tenant.slug,
          description: tenant.description,
          avatarUrl: tenant.avatarUrl,
          status: tenant.status,
          parentTenantId: tenant.parentTenantId,
          depth: tenant.depth,
          role,
          // 切换判定以服务端为准：待开通/已停用不可切换进入经营后台，
          // 仅只读查看订阅与申请状态；总部在平台管理中处理店铺状态。
          access: storeSwitchAccess({
            status: tenant.status,
            isMember: true,
            isPlatformAdmin: Boolean(auth.platformAdmin),
          }),
          // 邀请码仅本店店主/管理员可见，用于邀请下级开店。
          inviteCode: canManageStoreSubscription(role) ? tenant.inviteCode : null,
          primaryHostname: domainByTenant.get(tenant.id)?.hostname ?? null,
          primarySslStatus: domainByTenant.get(tenant.id)?.sslStatus ?? null,
          subscription: sub
            ? {
                planCode: sub.planCode,
                cycle: sub.cycle,
                status: subscriptionStateAt(sub, new Date()),
                currentPeriodEnd: sub.currentPeriodEnd,
                graceEndsAt: sub.graceEndsAt,
                pendingPlanCode: sub.pendingPlanCode,
                pendingCycle: sub.pendingCycle,
                effectiveAt: sub.effectiveAt,
                autoRenew: sub.autoRenew,
              }
            : null,
          kind: tenantKind({ isMerchantShop: Boolean(tenant.merchantShop) || merchantShopIds.has(tenant.id), parentTenantId: tenant.parentTenantId, hasSubscription: Boolean(tenant.storeSubscription) }),
        };
        }),
    };
  });

  app.get("/v1/commercial/my/subscription-orders", async (req) => {
    const auth = await requireUser(req, prisma);
    const orders = await withUserTransaction(prisma, auth.user.id, (tx) =>
      tx.platformSubscriptionOrder.findMany({
        where: { userId: auth.user.id },
        orderBy: { createdAt: "desc" },
        take: 100,
      }),
    );
    return { orders: orders.map(serializeOrder) };
  });

  /* ---------------- 订阅订单创建（续费/升级） ---------------- */

  async function createSubscriptionOrder(userId: string, data: Prisma.PlatformSubscriptionOrderUncheckedCreateInput) {
    try {
      return await withUserTransaction(prisma, userId, (tx) =>
        tx.platformSubscriptionOrder.create({ data }),
      );
    } catch (error) {
      if ((error as { code?: string }).code === "P2002") {
        throw conflict("Idempotency-Key 已被占用");
      }
      throw error;
    }
  }

  app.post("/v1/commercial/subscription-orders", async (req, reply) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const body = z
      .object({
        type: z.enum(["NEW", "RENEW", "UPGRADE"]),
        applicationId: z.string().min(1).max(128).optional(),
        tenantId: z.string().min(1).max(128).optional(),
        planCode: planCodeSchema.optional(),
        billingCycle: cycleSchema.optional(),
        idempotencyKey: z.string().min(8).max(128).optional(),
      })
      .parse(req.body);
    const idempotencyKey = idempotencyKeyOf(req, body.idempotencyKey);
    // 他人订单在用户策略下不可见；回放查不到后创建撞全局唯一键时，
    // 下方统一映射为通用冲突文案，不泄露订单存在性细节。
    const existing = await withUserTransaction(prisma, auth.user.id, (tx) =>
      tx.platformSubscriptionOrder.findUnique({ where: { idempotencyKey } }),
    );
    if (existing) {
      if (existing.userId !== auth.user.id) throw conflict("Idempotency-Key 已被占用");
      return reply.code(200).send({ order: serializeOrder(existing), replayed: true });
    }
    const now = new Date();
    const expiresAt = new Date(now.getTime() + APPLICATION_TTL_HOURS * 3_600_000);

    if (body.type === "NEW") {
      if (!body.applicationId) throw badRequest("NEW 订单必须指定 applicationId");
      // B-U 本人策略：入用户事务读本人申请，保留 userId 过滤双保险。
      const application = await withUserTransaction(prisma, auth.user.id, (tx) =>
        tx.storeApplication.findFirst({
          where: { id: body.applicationId, userId: auth.user.id },
        }),
      );
      if (!application) throw notFound("申请不存在");
      if (application.status !== "PENDING_PAYMENT" || application.expiresAt <= now) {
        throw badRequest("申请已过期或已处理，不能再创建订单");
      }
      const pending = await withUserTransaction(prisma, auth.user.id, (tx) =>
        tx.platformSubscriptionOrder.findFirst({
          where: { applicationId: application.id, status: "PENDING" },
          orderBy: { createdAt: "desc" },
        }),
      );
      if (pending) return reply.code(200).send({ order: serializeOrder(pending), replayed: true });
      const plan = await loadPlan(application.planCode);
      const order = await createSubscriptionOrder(auth.user.id, {
          orderNo: createOrderNo(),
          userId: auth.user.id,
          applicationId: application.id,
          type: "NEW",
          planCode: application.planCode,
          cycle: application.billingCycle,
          amountMinor: priceForPlan(plan, application.billingCycle),
          currency: plan.currency ?? "CNY",
          idempotencyKey,
          expiresAt: application.expiresAt,
          meta: { priceStatus: plan.priceStatus, hostname: application.hostname },
      });
      return reply.code(201).send({ order: serializeOrder(order) });
    }

    if (!body.tenantId) throw badRequest("续费/升级订单必须指定 tenantId");
    await requireStoreManager(body.tenantId, auth);
    const subscription = await withTenantTransaction(prisma, body.tenantId, (tx) =>
      tx.storeSubscription.findUnique({ where: { tenantId: body.tenantId } }),
    );
    if (body.type === "UPGRADE" && !subscription) throw badRequest("店铺尚无订阅，不能升级，请先续费开通");
    const targetPlanCode = body.planCode ?? subscription?.planCode;
    if (!targetPlanCode) throw badRequest("必须指定目标套餐 planCode");
    const targetPlan = await loadPlan(targetPlanCode);
    const cycle: BillingCycle = body.billingCycle ?? subscription?.cycle ?? "MONTHLY";
    const currentPlan = subscription ? await loadPlan(subscription.planCode) : null;
    const amountMinor = subscriptionOrderAmountMinor({
      type: body.type,
      targetPlan,
      cycle,
      current:
        subscription && currentPlan
          ? { plan: currentPlan, cycle: subscription.cycle, currentPeriodEnd: subscription.currentPeriodEnd }
          : null,
      now,
    });
    const order = await createSubscriptionOrder(auth.user.id, {
        orderNo: createOrderNo(),
        userId: auth.user.id,
        tenantId: body.tenantId,
        type: body.type,
        planCode: targetPlanCode,
        cycle,
        amountMinor,
        currency: targetPlan.currency ?? "CNY",
        idempotencyKey,
        expiresAt,
        meta: {
          priceStatus: targetPlan.priceStatus,
          fromPlanCode: subscription?.planCode ?? null,
          fromCycle: subscription?.cycle ?? null,
          periodEndUnchanged: body.type === "UPGRADE",
        },
    });
    return reply.code(201).send({ order: serializeOrder(order) });
  });

  /* ---------------- 降级排期 / 自动续费标记 ---------------- */

  app.post("/v1/commercial/my/stores/:tenantId/downgrade", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const { tenantId } = tenantIdParam.parse(req.params);
    const body = z.object({ planCode: planCodeSchema, billingCycle: cycleSchema.optional() }).parse(req.body);
    await requireStoreManager(tenantId, auth);
    const subscription = await withTenantTransaction(prisma, tenantId, (tx) =>
      tx.storeSubscription.findUnique({ where: { tenantId } }),
    );
    if (!subscription) throw badRequest("店铺尚无订阅");
    await loadPlan(body.planCode);
    const scheduled = planDowngrade(subscription, body.planCode, body.billingCycle ?? subscription.cycle);
    // llx_app 对 StoreSubscription 只有 pending*/effectiveAt/autoRenew
    // 列级 UPDATE 授权，生命周期列改写会被数据库拒绝。
    const updated = await withTenantTransaction(prisma, tenantId, (tx) =>
      tx.storeSubscription.update({ where: { tenantId }, data: scheduled }),
    );
    await writeTenantAudit(prisma, tenantId, auth.user.id, "commercial.downgrade_scheduled", "StoreSubscription", updated.id, {
      pendingPlanCode: scheduled.pendingPlanCode,
      effectiveAt: scheduled.effectiveAt.toISOString(),
    });
    return {
      subscription: updated,
      note: "降级在当前周期结束时生效，不退差价；生效前可取消排期。",
    };
  });

  app.post("/v1/commercial/my/stores/:tenantId/downgrade/cancel", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const { tenantId } = tenantIdParam.parse(req.params);
    await requireStoreManager(tenantId, auth);
    const updated = await withTenantTransaction(prisma, tenantId, (tx) =>
      tx.storeSubscription.update({
        where: { tenantId },
        data: { pendingPlanCode: null, pendingCycle: null, effectiveAt: null },
      }),
    );
    return { subscription: updated };
  });

  app.patch("/v1/commercial/my/stores/:tenantId/subscription", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const { tenantId } = tenantIdParam.parse(req.params);
    const body = z.object({ autoRenew: z.boolean() }).parse(req.body);
    await requireStoreManager(tenantId, auth);
    const updated = await withTenantTransaction(prisma, tenantId, (tx) =>
      tx.storeSubscription.update({
        where: { tenantId },
        data: { autoRenew: body.autoRenew },
      }),
    );
    return {
      subscription: updated,
      note: "autoRenew 仅为意愿标记；未接入真实支付渠道前不会自动扣款，到期仍需创建续费订单并由总部确认。",
    };
  });

  /* ---------------- 下级只读脱敏统计（无任何下级写接口） ---------------- */

  app.get("/v1/commercial/my/stores/:tenantId/subtree-stats", async (req) => {
    const auth = await requireUser(req, prisma);
    const { tenantId } = tenantIdParam.parse(req.params);
    const ancestor = await prisma.tenant.findUnique({ where: { id: tenantId } });
    if (!ancestor) throw notFound("店铺不存在");
    const isPlatformReader = (() => {
      try {
        requirePlatform(auth, false);
        return true;
      } catch {
        return false;
      }
    })();
    if (!isPlatformReader) {
      const member = await memberOf(tenantId, auth.user.id);
      if (!member || !canManageStoreSubscription(member.role, member.status)) {
        throw new AppError(403, "FORBIDDEN", "只有本店店主或管理员可以查看下级统计");
      }
    }
    const descendantSelect = {
      id: true, name: true, slug: true, depth: true, status: true,
      parentTenantId: true, hierarchyPath: true,
      merchantShop: { select: { id: true } }, storeSubscription: { select: { id: true } },
    } as const;
    let descendantRows;
    if (ancestor.hierarchyPath && ancestor.hierarchyPath !== "/") {
      descendantRows = await prisma.tenant.findMany({
        where: { hierarchyPath: { startsWith: ancestor.hierarchyPath }, id: { not: ancestor.id } },
        orderBy: [{ depth: "asc" }, { createdAt: "asc" }],
        take: 2000,
        select: descendantSelect,
      });
    } else {
      const all = await prisma.tenant.findMany({ take: 2000, select: descendantSelect });
      descendantRows = collectDescendants(all, ancestor);
    }
    // 下级分站统计只算真分站，商家独立店铺不混入。
    const descendantMerchantIds = await merchantShopTenantIds(platformPrisma, descendantRows.map((r) => r.id));
    let descendants = descendantRows.filter(
      (row) => tenantKind({ isMerchantShop: Boolean(row.merchantShop) || descendantMerchantIds.has(row.id), parentTenantId: row.parentTenantId, hasSubscription: Boolean(row.storeSubscription) }) === "BRANCH",
    );
    const truncated = descendants.length > 200;
    descendants = descendants.slice(0, 200);
    // 跨租户窄读：仅 tenantId/planCode 脱敏统计，走平台 client，
    // 并由下方 writeTenantAudit 记录查看行为。
    const subscriptions = await platformPrisma.storeSubscription.findMany({
      where: { tenantId: { in: descendants.map((tenant) => tenant.id) } },
      select: { tenantId: true, planCode: true },
    });
    const planByTenant = new Map(subscriptions.map((sub) => [sub.tenantId, sub.planCode]));
    const stats: SubtreeStoreStat[] = [];
    for (const tenant of descendants) {
      // 逐店在该店 RLS 上下文内只取聚合计数/金额，不取客户与订单明细。
      const aggregate = await withTenantTransaction(prisma, tenant.id, async (tx) => {
        const [productCount, paid, memberCount] = await Promise.all([
          tx.product.count({ where: { tenantId: tenant.id, status: "ACTIVE" } }),
          tx.order.aggregate({
            where: {
              tenantId: tenant.id,
              status: { in: ["PAID", "PROCESSING", "FULFILLED"] },
            },
            _count: { _all: true },
            _sum: { totalMinor: true },
          }),
          tx.tenantMember.count({ where: { tenantId: tenant.id, status: "ACTIVE" } }),
        ]);
        return { productCount, paid, memberCount };
      });
      stats.push({
        tenantId: tenant.id,
        name: tenant.name,
        slug: tenant.slug,
        depth: tenant.depth,
        direct:
          tenant.parentTenantId === ancestor.id ||
          isDirectChildPath(ancestor.hierarchyPath, tenant.hierarchyPath),
        status: tenant.status,
        planCode: planByTenant.get(tenant.id) ?? null,
        productCount: aggregate.productCount,
        paidOrderCount: aggregate.paid._count._all,
        revenueMinor: aggregate.paid._sum.totalMinor ?? 0,
        memberCount: aggregate.memberCount,
      });
    }
    await writeTenantAudit(prisma, tenantId, auth.user.id, "commercial.subtree_stats_viewed", "Tenant", tenantId, {
      descendantCount: stats.length,
      platformReader: isPlatformReader,
    });
    return { ancestor: { tenantId: ancestor.id, name: ancestor.name, slug: ancestor.slug }, truncated, ...summarizeSubtreeStats(stats) };
  });

  /* ---------------- 总部：支付确认（幂等） ---------------- */

  app.post("/v1/commercial/platform/subscription-orders/:id/confirm-payment", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    requirePlatform(auth, true);
    const { id } = idParam.parse(req.params);
    const body = z
      .object({
        provider: z.string().trim().min(1).max(64).optional(),
        providerTradeId: z.string().trim().min(1).max(128).optional(),
        note: z.string().trim().max(500).optional(),
      })
      .parse(req.body ?? {});
    const now = new Date();

    const result = await withPlatformTransaction(platformPrisma, async (tx) => {
      // 行锁串行化并发确认；已 PAID 回放成功，绝不重复建店/续费。
      await tx.$queryRaw`SELECT "id" FROM "PlatformSubscriptionOrder" WHERE "id" = ${id} FOR UPDATE`;
      const order = await tx.platformSubscriptionOrder.findUnique({
        where: { id },
        include: { application: true, user: { select: { id: true, email: true } } },
      });
      if (!order) throw notFound("订阅订单不存在");
      const decision = decidePaymentConfirmation(order, now);
      if (decision.action === "already_paid") {
        return { alreadyConfirmed: true, order, tenantId: order.tenantId };
      }
      if (decision.action === "reject") throw badRequest(decision.reason);

      let tenantId = order.tenantId;

      if (order.type === "NEW") {
        const application = order.application;
        if (!application) throw badRequest("NEW 订单缺少开店申请");
        if (application.createdTenantId) {
          tenantId = application.createdTenantId;
        } else {
          if (application.status !== "PENDING_PAYMENT") throw badRequest("开店申请状态已变更");
          const parent = application.parentTenantId
            ? await tx.tenant.findUnique({ where: { id: application.parentTenantId } })
            : null;
          if (application.parentTenantId && !parent) throw badRequest("上级店铺不存在");
          let inviteCode = createInviteCode();
          for (let attempt = 0; attempt < 5; attempt += 1) {
            const clash = await tx.tenant.findUnique({ where: { inviteCode }, select: { id: true } });
            if (!clash) break;
            inviteCode = createInviteCode();
          }
          // 店铺标识优先用前缀；同前缀已在其他后缀建店时派生唯一标识，
          // 域名仍以申请 hostname 为准，互不影响。
          let slug = application.prefix;
          if (await tx.tenant.findUnique({ where: { slug }, select: { id: true } })) {
            const suffixHead = (application.domainSuffix ?? application.hostname.split(".").slice(1).join("."))
              .split(".")[0]
              .replace(/[^a-z0-9-]/g, "")
              .slice(0, 12);
            slug = `${application.prefix}-${suffixHead || "store"}`.slice(0, 40);
            for (let attempt = 2; await tx.tenant.findUnique({ where: { slug }, select: { id: true } }); attempt += 1) {
              slug = `${application.prefix}-${suffixHead || "store"}-${attempt}`.slice(0, 40);
            }
          }
          const tenant = await tx.tenant.create({
            data: {
              slug,
              name: application.storeName,
              mode: parent ? "RESELLER" : "INDEPENDENT",
              parentTenantId: parent?.id,
              description: application.intro,
              avatarUrl: application.avatarUrl,
              inviteCode,
              hierarchyPath: "/",
              depth: parent ? parent.depth + 1 : 0,
              status: "ACTIVE",
            },
          });
          const parentPath =
            parent && parent.hierarchyPath !== "/" ? parent.hierarchyPath : parent ? `/${parent.id}/` : "/";
          const hierarchyPath = buildHierarchyPath(parentPath, tenant.id);
          await tx.tenant.update({ where: { id: tenant.id }, data: { hierarchyPath } });
          tenantId = tenant.id;
          // 租户 RLS 上下文：成员/品牌/审计按新租户写入。
          await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${tenant.id}, true)`;
          // 分站后台账号：申请时填写了管理员邮箱/密码则建号为店主，
          // 申请人同时保留管理员成员身份（可管订阅）；未填则申请人为店主。
          let ownerUserId = application.userId;
          let ownerEmail = order.user.email;
          if (application.adminEmail && application.adminPasswordHash
            && normalizeEmail(application.adminEmail) !== normalizeEmail(order.user.email)) {
            const adminUser = await tx.user.create({
              data: {
                email: normalizeEmail(application.adminEmail),
                passwordHash: application.adminPasswordHash,
                displayName: application.storeName,
                status: "ACTIVE",
                emailVerifiedAt: now,
              },
            });
            ownerUserId = adminUser.id;
            ownerEmail = adminUser.email;
          }
          await tx.tenantMember.create({
            data: {
              tenantId: tenant.id,
              userId: ownerUserId,
              email: ownerEmail,
              role: "OWNER",
              status: "ACTIVE",
              acceptedAt: now,
            },
          });
          if (ownerUserId !== application.userId) {
            await tx.tenantMember.create({
              data: {
                tenantId: tenant.id,
                userId: application.userId,
                email: order.user.email,
                role: "ADMIN",
                status: "ACTIVE",
                acceptedAt: now,
              },
            });
          }
          await tx.tenantBrand.create({
            data: {
              tenantId: tenant.id,
              brandName: application.storeName,
              logoUrl: application.avatarUrl,
              template: "simple",
            },
          });
          await tx.tenantDomain.create({
            data: {
              tenantId: tenant.id,
              hostname: application.hostname,
              domainType: "SYSTEM_SUBDOMAIN",
              verified: true,
              verifiedAt: now,
              verificationStatus: "VERIFIED",
              domainStatus: "ACTIVE",
              isPrimary: true,
              activatedAt: now,
              seoTitle: application.seoTitle ?? application.storeName,
              seoDescription: application.seoDescription ?? application.intro,
              seoKeywords: application.seoKeywords,
              // 系统子域名靠泛解析 + 通配符证书自动生效：开通时先记
              // PENDING，事务提交后自动实测（TLS/证书文件）回写真实
              // 状态，泛证书真实覆盖才 VALID，不按声明开关虚报。
              sslStatus: "PENDING",
              sslIssuer: null,
              sslLastCheckedAt: null,
              lastSslDetail: {
                mode: "wildcard",
                hostname: application.hostname,
                note: "等待自动 SSL 实测：泛解析与通配符证书实际生效后记为 VALID，见 docs/泛域名与自动SSL教程.md",
              },
            },
          });
          await tx.storeSubscription.create({
            data: {
              tenantId: tenant.id,
              planCode: order.planCode,
              cycle: order.cycle,
              status: "ACTIVE",
              currentPeriodStart: now,
              currentPeriodEnd: addCycle(now, order.cycle),
            },
          });
          await tx.storeApplication.update({
            where: { id: application.id },
            // 开通后清空管理员密码哈希，申请记录不长期留存凭据材料。
            data: { status: "APPROVED", createdTenantId: tenant.id, reviewedByUserId: auth.user.id, adminPasswordHash: null },
          });
          await tx.auditLog.create({
            data: {
              tenantId: tenant.id,
              actorType: "PLATFORM_ADMIN",
              actorId: auth.user.id,
              action: "commercial.store_created",
              targetType: "StoreApplication",
              targetId: application.id,
              detail: { hostname: application.hostname, planCode: order.planCode, cycle: order.cycle },
            },
          });
        }
      } else if (order.type === "RENEW") {
        if (!tenantId) throw badRequest("续费订单缺少店铺");
        await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;
        const subscription = await tx.storeSubscription.findUnique({ where: { tenantId } });
        const period = renewalPeriod(subscription, order.cycle, now);
        const wasExpirySuspended = subscription?.status === "SUSPENDED" || subscription?.status === "GRACE";
        await tx.storeSubscription.upsert({
          where: { tenantId },
          create: {
            tenantId,
            planCode: order.planCode,
            cycle: order.cycle,
            status: "ACTIVE",
            currentPeriodStart: period.start,
            currentPeriodEnd: period.end,
          },
          update: {
            planCode: order.planCode,
            cycle: order.cycle,
            status: "ACTIVE",
            currentPeriodStart: period.start,
            currentPeriodEnd: period.end,
            graceEndsAt: null,
            suspendedAt: null,
            pendingPlanCode: null,
            pendingCycle: null,
            effectiveAt: null,
          },
        });
        // 仅恢复因到期暂停的店铺；总部手动冻结（订阅仍 ACTIVE）不被续费擅自解冻。
        if (wasExpirySuspended || !subscription) {
          await tx.tenant.updateMany({
            where: { id: tenantId, status: "SUSPENDED" },
            data: { status: "ACTIVE" },
          });
        }
      } else {
        // UPGRADE：补差价立即升级，周期结束日不变。
        if (!tenantId) throw badRequest("升级订单缺少店铺");
        await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;
        const subscription = await tx.storeSubscription.findUnique({ where: { tenantId } });
        if (!subscription) throw badRequest("店铺尚无订阅，不能升级");
        await tx.storeSubscription.update({
          where: { tenantId },
          data: {
            planCode: order.planCode,
            cycle: order.cycle,
            pendingPlanCode: null,
            pendingCycle: null,
            effectiveAt: null,
          },
        });
      }

      const paid = await tx.platformSubscriptionOrder.update({
        where: { id: order.id },
        data: {
          status: "PAID",
          paidAt: now,
          tenantId,
          provider: body.provider ?? "MANUAL_PLATFORM_CONFIRMATION",
          providerTradeId: body.providerTradeId,
          meta: {
            ...((order.meta as Record<string, unknown> | null) ?? {}),
            confirmedByUserId: auth.user.id,
            confirmNote: body.note ?? null,
          } as Prisma.InputJsonValue,
        },
      });
      await tx.platformAuditLog.create({
        data: {
          actorType: "USER",
          actorId: auth.user.id,
          action: "commercial.subscription_order_confirmed",
          targetType: "PlatformSubscriptionOrder",
          targetId: order.id,
          detail: { orderNo: order.orderNo, type: order.type, amountMinor: order.amountMinor, tenantId },
        },
      });
      return { alreadyConfirmed: false, order: paid, tenantId };
    });

    const primaryBeforeSsl = result.tenantId
      ? await prisma.tenantDomain.findFirst({
          where: { tenantId: result.tenantId, isPrimary: true },
          select: { hostname: true },
        })
      : null;
    const sslCheck = primaryBeforeSsl && result.tenantId
      ? await applyAutoDomainSslForShop(
          prisma,
          { shopTenantId: result.tenantId, hostname: primaryBeforeSsl.hostname },
          {
            certPath: config.wildcardSslCertPath ?? null,
            declaredReady: config.wildcardSslReady,
            actorId: auth.user.id,
          },
        )
      : null;
    const primaryDomain = result.tenantId
      ? await prisma.tenantDomain.findFirst({
          where: { tenantId: result.tenantId, isPrimary: true },
          select: { hostname: true, domainStatus: true, sslStatus: true },
        })
      : null;
    return {
      alreadyConfirmed: result.alreadyConfirmed,
      order: serializeOrder(result.order),
      tenantId: result.tenantId,
      shop: primaryDomain
        ? {
            tenantId: result.tenantId,
            hostname: primaryDomain.hostname,
            backendUrl: `${primaryDomain.sslStatus === "VALID" ? "https" : "http"}://${primaryDomain.hostname}/admin`,
            domainStatus: primaryDomain.domainStatus,
            sslStatus: primaryDomain.sslStatus,
            sslDetail: sslCheck?.detail ?? null,
            sslSource: sslCheck?.source ?? null,
          }
        : null,
    };
  });

  app.post("/v1/commercial/platform/subscription-orders/:id/refund", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    requirePlatform(auth, true);
    const { id } = idParam.parse(req.params);
    const body = z
      .object({ refundMinor: z.number().int().positive(), reason: z.string().trim().max(500).optional() })
      .parse(req.body);
    const order = await platformPrisma.platformSubscriptionOrder.findUnique({ where: { id } });
    if (!order) throw notFound("订阅订单不存在");
    if (!["PAID", "PARTIALLY_REFUNDED"].includes(order.status)) throw badRequest("只有已付款订单可登记退款");
    assertRefundWithinPaid(order, body.refundMinor);
    const refundMinor = order.refundMinor + body.refundMinor;
    const updated = await platformPrisma.platformSubscriptionOrder.update({
      where: { id },
      data: {
        refundMinor,
        status: refundMinor >= order.amountMinor ? "REFUNDED" : "PARTIALLY_REFUNDED",
      },
    });
    await writePlatformAudit(platformPrisma, auth.user.id, "commercial.subscription_order_refunded", "PlatformSubscriptionOrder", id, {
      refundMinor: body.refundMinor,
      reason: body.reason ?? null,
      note: "人工登记退款，未调用任何支付渠道",
    });
    return { order: serializeOrder(updated) };
  });

  /* ---------------- 总部：到期扫描 ---------------- */

  app.post("/v1/commercial/platform/subscriptions/scan", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    requirePlatform(auth, true);
    const now = new Date();
    const summary = {
      expiredApplications: 0,
      expiredOrders: 0,
      remindersCreated: 0,
      enteredGrace: 0,
      suspended: 0,
      pendingApplied: 0,
    };

    const expiredApps = await platformPrisma.storeApplication.findMany({
      where: { status: "PENDING_PAYMENT", expiresAt: { lte: now } },
      take: 500,
    });
    for (const application of expiredApps) {
      // 条件更新：扫描读后申请可能已被释放/取消/确认，where 固定
      // PENDING_PAYMENT + 已过期 + 原 hostname，count=0 跳过不计数，
      // 不重复改写 hostname、不覆盖并发状态变更。
      const expired = await withPlatformTransaction(platformPrisma, async (tx) => {
        const updated = await tx.storeApplication.updateMany({
          where: {
            id: application.id,
            status: "PENDING_PAYMENT",
            expiresAt: { lte: now },
            hostname: application.hostname,
          },
          data: { status: "EXPIRED", hostname: `${application.hostname}.released.${application.id}` },
        });
        if (updated.count === 1) {
          await tx.platformSubscriptionOrder.updateMany({
            where: { applicationId: application.id, status: "PENDING" },
            data: { status: "EXPIRED" },
          });
        }
        return updated.count;
      });
      summary.expiredApplications += expired;
    }
    const expiredOrders = await platformPrisma.platformSubscriptionOrder.updateMany({
      where: { status: "PENDING", expiresAt: { lte: now } },
      data: { status: "EXPIRED" },
    });
    summary.expiredOrders = expiredOrders.count;

    const subscriptions = await platformPrisma.storeSubscription.findMany({
      where: { status: { in: ["ACTIVE", "GRACE"] } },
      take: 2000,
    });
    for (const subscription of subscriptions) {
      const due = dueReminders(subscription.currentPeriodEnd, now);
      if (due.length) {
        const schedule = new Map(reminderSchedule(subscription.currentPeriodEnd).map((item) => [item.kind, item.scheduledFor]));
        const created = await platformPrisma.subscriptionReminder.createMany({
          data: due.map((kind) => ({
            tenantId: subscription.tenantId,
            subscriptionId: subscription.id,
            kind,
            status: "PENDING" as const,
            scheduledFor: schedule.get(kind) ?? now,
            dedupeKey: reminderDedupeKey(subscription.id, subscription.currentPeriodEnd, kind),
            detail: { planCode: subscription.planCode, currentPeriodEnd: subscription.currentPeriodEnd.toISOString() },
          })),
          skipDuplicates: true,
        });
        summary.remindersCreated += created.count;
      }

      if (pendingChangeDue(subscription, now) && subscription.pendingPlanCode) {
        await platformPrisma.storeSubscription.update({
          where: { id: subscription.id },
          data: {
            planCode: subscription.pendingPlanCode,
            cycle: subscription.pendingCycle ?? subscription.cycle,
            pendingPlanCode: null,
            pendingCycle: null,
            effectiveAt: null,
          },
        });
        summary.pendingApplied += 1;
      }

      const state = subscriptionStateAt(subscription, now);
      if (state === "GRACE" && subscription.status === "ACTIVE") {
        await platformPrisma.storeSubscription.update({
          where: { id: subscription.id },
          data: { status: "GRACE", graceEndsAt: graceEndsAt(subscription.currentPeriodEnd) },
        });
        summary.enteredGrace += 1;
      } else if (state === "SUSPENDED" && subscription.status !== "SUSPENDED") {
        await withPlatformTransaction(platformPrisma, async (tx) => {
          await tx.storeSubscription.update({
            where: { id: subscription.id },
            data: {
              status: "SUSPENDED",
              graceEndsAt: graceEndsAt(subscription.currentPeriodEnd),
              suspendedAt: now,
            },
          });
          await tx.tenant.updateMany({
            where: { id: subscription.tenantId, status: "ACTIVE" },
            data: { status: "SUSPENDED" },
          });
        });
        summary.suspended += 1;
      }
    }
    await writePlatformAudit(platformPrisma, auth.user.id, "commercial.subscription_scan", "StoreSubscription", undefined, {
      ...summary,
      reminderNote: "提醒记录为 PENDING，待通知渠道接入后发送，未虚构发送结果",
    });
    return { scannedAt: now, ...summary };
  });

  /* ---------------- 总部：总览 / 订阅 / 收入 / 关系树 / 冻结恢复 ---------------- */

  app.get("/v1/commercial/platform/overview", async (req) => {
    const auth = await requireUser(req, prisma);
    requirePlatform(auth, false);
    const [allTenants, subsByStatus, subsByPlan, pendingApps, paid] = await Promise.all([
      platformPrisma.tenant.findMany({
        select: { status: true, parentTenantId: true, merchantShop: { select: { id: true } }, storeSubscription: { select: { id: true } } },
      }),
      platformPrisma.storeSubscription.groupBy({ by: ["status"], _count: { _all: true } }),
      platformPrisma.storeSubscription.groupBy({ by: ["planCode"], _count: { _all: true } }),
      platformPrisma.storeApplication.count({ where: { status: "PENDING_PAYMENT" } }),
      platformPrisma.platformSubscriptionOrder.aggregate({
        where: { status: { in: ["PAID", "PARTIALLY_REFUNDED", "REFUNDED"] } },
        _count: { _all: true },
        _sum: { amountMinor: true, refundMinor: true },
      }),
    ]);
    // 店铺状态计数只算真分站，商家独立店铺与主站不混入分站统计。
    const branchTenants = allTenants.filter(
      (row) => tenantKind({ isMerchantShop: Boolean(row.merchantShop), parentTenantId: row.parentTenantId, hasSubscription: Boolean(row.storeSubscription) }) === "BRANCH",
    );
    const tenantsByStatus = ["ACTIVE", "PENDING", "SUSPENDED"].map((status) => ({
      status,
      _count: { _all: branchTenants.filter((row) => row.status === status).length },
    }));
    return {
      tenantsByStatus,
      subscriptionsByStatus: subsByStatus,
      subscriptionsByPlan: subsByPlan,
      pendingApplications: pendingApps,
      paidOrderCount: paid._count._all,
      grossRevenueMinor: paid._sum.amountMinor ?? 0,
      refundMinor: paid._sum.refundMinor ?? 0,
      netRevenueMinor: (paid._sum.amountMinor ?? 0) - (paid._sum.refundMinor ?? 0),
    };
  });

  app.get("/v1/commercial/platform/subscriptions", async (req) => {
    const auth = await requireUser(req, prisma);
    requirePlatform(auth, false);
    const query = z
      .object({
        status: z.enum(["ACTIVE", "GRACE", "SUSPENDED", "CANCELLED"]).optional(),
        planCode: planCodeSchema.optional(),
      })
      .parse(req.query);
    const subscriptions = await platformPrisma.storeSubscription.findMany({
      where: { status: query.status, planCode: query.planCode },
      orderBy: { currentPeriodEnd: "asc" },
      take: 500,
      include: { tenant: { select: { id: true, name: true, slug: true, status: true, parentTenantId: true, depth: true } } },
    });
    return { subscriptions };
  });

  app.get("/v1/commercial/platform/applications", async (req) => {
    const auth = await requireUser(req, prisma);
    requirePlatform(auth, false);
    const applications = await platformPrisma.storeApplication.findMany({
      orderBy: { createdAt: "desc" },
      take: 500,
      include: { orders: { orderBy: { createdAt: "desc" }, take: 1 } },
    });
    return {
      applications: applications.map(({ orders, ...application }) => ({
        ...serializeApplication(application),
        latestOrder: orders[0] ? serializeOrder(orders[0]) : null,
      })),
    };
  });

  app.get("/v1/commercial/platform/subscription-orders", async (req) => {
    const auth = await requireUser(req, prisma);
    requirePlatform(auth, false);
    const query = z
      .object({ status: z.enum(["PENDING", "PAID", "CANCELLED", "EXPIRED", "REFUNDED", "PARTIALLY_REFUNDED"]).optional() })
      .parse(req.query);
    const orders = await platformPrisma.platformSubscriptionOrder.findMany({
      where: { status: query.status },
      orderBy: { createdAt: "desc" },
      take: 500,
    });
    return { orders: orders.map(serializeOrder) };
  });

  app.get("/v1/commercial/platform/revenue", async (req) => {
    const auth = await requireUser(req, prisma);
    requirePlatform(auth, false);
    const paidWhere = {
      status: { in: ["PAID", "PARTIALLY_REFUNDED", "REFUNDED"] as Array<"PAID" | "PARTIALLY_REFUNDED" | "REFUNDED"> },
    };
    const [total, byType, byPlan] = await Promise.all([
      platformPrisma.platformSubscriptionOrder.aggregate({
        where: paidWhere,
        _count: { _all: true },
        _sum: { amountMinor: true, refundMinor: true },
      }),
      platformPrisma.platformSubscriptionOrder.groupBy({
        by: ["type"],
        where: paidWhere,
        _count: { _all: true },
        _sum: { amountMinor: true, refundMinor: true },
      }),
      platformPrisma.platformSubscriptionOrder.groupBy({
        by: ["planCode"],
        where: paidWhere,
        _count: { _all: true },
        _sum: { amountMinor: true, refundMinor: true },
      }),
    ]);
    const net = (row: { _sum: { amountMinor: number | null; refundMinor: number | null } }) =>
      (row._sum.amountMinor ?? 0) - (row._sum.refundMinor ?? 0);
    return {
      paidOrderCount: total._count._all,
      grossRevenueMinor: total._sum.amountMinor ?? 0,
      refundMinor: total._sum.refundMinor ?? 0,
      netRevenueMinor: net(total),
      byType: byType.map((row) => ({ ...row, netRevenueMinor: net(row) })),
      byPlan: byPlan.map((row) => ({ ...row, netRevenueMinor: net(row) })),
    };
  });

  app.get("/v1/commercial/platform/tree", async (req) => {
    const auth = await requireUser(req, prisma);
    requirePlatform(auth, false);
    const [tenants, subscriptions] = await Promise.all([
      platformPrisma.tenant.findMany({
        orderBy: [{ depth: "asc" }, { createdAt: "asc" }],
        take: 2000,
        select: {
          id: true, name: true, slug: true, status: true, mode: true,
          parentTenantId: true, hierarchyPath: true, depth: true, inviteCode: true,
          description: true, avatarUrl: true, createdAt: true,
          merchantShop: { select: { id: true } },
        },
      }),
      platformPrisma.storeSubscription.findMany({
        select: { tenantId: true, planCode: true, cycle: true, status: true, currentPeriodEnd: true },
      }),
    ]);
    const subByTenant = new Map(subscriptions.map((sub) => [sub.tenantId, sub]));
    type TreeNode = Omit<(typeof tenants)[number], "merchantShop"> & {
      kind: ReturnType<typeof tenantKind>;
      subscription: (typeof subscriptions)[number] | null;
      children: TreeNode[];
    };
    // 分站树只含主站与真分站，商家独立店铺不挂进分站上下级关系。
    const visibleTenants = tenants.filter(
      (tenant) => tenantKind({ isMerchantShop: Boolean(tenant.merchantShop), parentTenantId: tenant.parentTenantId, hasSubscription: subByTenant.has(tenant.id) }) !== "MERCHANT",
    );
    const nodes = new Map<string, TreeNode>(
      visibleTenants.map(({ merchantShop: _merchantShop, ...tenant }) => [tenant.id, {
        ...tenant,
        kind: tenantKind({ isMerchantShop: false, parentTenantId: tenant.parentTenantId, hasSubscription: subByTenant.has(tenant.id) }),
        subscription: subByTenant.get(tenant.id) ?? null,
        children: [],
      }]),
    );
    const roots: TreeNode[] = [];
    for (const node of nodes.values()) {
      const parent = node.parentTenantId ? nodes.get(node.parentTenantId) : undefined;
      if (parent) parent.children.push(node);
      else roots.push(node);
    }
    return { roots, tenantCount: visibleTenants.length, branchCount: visibleTenants.filter((tenant) => tenantKind({ isMerchantShop: false, parentTenantId: tenant.parentTenantId, hasSubscription: subByTenant.has(tenant.id) }) === "BRANCH").length };
  });

  app.post("/v1/commercial/platform/tenants/:tenantId/freeze", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    requirePlatform(auth, true);
    const { tenantId } = tenantIdParam.parse(req.params);
    const body = z.object({ reason: z.string().trim().max(500).optional() }).parse(req.body ?? {});
    const tenant = await platformPrisma.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant) throw notFound("店铺不存在");
    const updated = await platformPrisma.tenant.update({ where: { id: tenantId }, data: { status: "SUSPENDED" } });
    await writePlatformAudit(platformPrisma, auth.user.id, "commercial.tenant_frozen", "Tenant", tenantId, {
      reason: body.reason ?? null,
    });
    return { tenant: { id: updated.id, name: updated.name, slug: updated.slug, status: updated.status } };
  });

  app.post("/v1/commercial/platform/tenants/:tenantId/restore", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    requirePlatform(auth, true);
    const { tenantId } = tenantIdParam.parse(req.params);
    const body = z.object({ force: z.boolean().default(false) }).parse(req.body ?? {});
    const tenant = await platformPrisma.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant) throw notFound("店铺不存在");
    const subscription = await platformPrisma.storeSubscription.findUnique({ where: { tenantId } });
    if (
      subscription &&
      subscriptionStateAt(subscription, new Date()) === "SUSPENDED" &&
      !body.force
    ) {
      throw badRequest("订阅已超宽限期暂停，请先续费；如确需强制恢复请传 force=true");
    }
    const updated = await withPlatformTransaction(platformPrisma, async (tx) => {
      const restored = await tx.tenant.update({ where: { id: tenantId }, data: { status: "ACTIVE" } });
      if (body.force && subscription?.status === "SUSPENDED") {
        await tx.storeSubscription.update({
          where: { tenantId },
          data: { status: "GRACE", suspendedAt: null },
        });
      }
      return restored;
    });
    await writePlatformAudit(platformPrisma, auth.user.id, "commercial.tenant_restored", "Tenant", tenantId, {
      force: body.force,
    });
    return { tenant: { id: updated.id, name: updated.name, slug: updated.slug, status: updated.status } };
  });

  app.get("/v1/commercial/platform/reminders", async (req) => {
    const auth = await requireUser(req, prisma);
    requirePlatform(auth, false);
    const reminders = await platformPrisma.subscriptionReminder.findMany({
      orderBy: { scheduledFor: "desc" },
      take: 500,
    });
    return { reminders };
  });
}
