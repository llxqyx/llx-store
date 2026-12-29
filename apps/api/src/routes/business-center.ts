import { createHash, randomBytes, randomInt } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { assertCsrf, hashToken, normalizeEmail, requireTenantPermission, requireUser, writeTenantAudit } from "../auth.js";
import { authHash } from "../secret.js";
import { sendUnifiedEmail } from "../mail-service.js";
import type { ApiConfig } from "../config.js";
import { withTenantTransaction } from "../db.js";
import { AppError, conflict, notFound } from "../errors.js";
import { encryptSecret } from "../secret.js";
import { resolveTenantImageUrl } from "../tenant-image-asset.js";
import { resolveTenant } from "../tenant.js";
import {
  deriveMerchantDomainPrefix,
  reviewMerchantApplication,
  serializeMerchant,
} from "../merchant-service.js";
import { assertStorePrefix } from "../commercial-service.js";
import {
  buildDomainPoolConfig,
  DEFAULT_MERCHANT_DOMAIN_SUFFIX,
  effectivePolicy,
  selectSystemDomainSuffix,
} from "../domain-service.js";
import { loadSuffixOptions } from "../domain-suffixes.js";
import { applyAutoDomainSslForShop } from "../domain-ssl-service.js";
import { decideMerchantAutoReview } from "../forbidden-word-service.js";
import { OutboundBlockedError } from "../outbound-http.js";
import { validateTenantWebhookUrl } from "../webhook-delivery.js";

const text = (max = 200) => z.string().trim().min(1).max(max);
const optionalText = (max = 500) => z.string().trim().max(max).optional().transform((v) => v || undefined);

export function registerBusinessCenterRoutes(app: FastifyInstance, prisma: PrismaClient, config: ApiConfig): void {
  app.get("/v1/business/content", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const [pages, advertisements] = await withTenantTransaction(prisma, tenant.id, async (tx) => [
      await tx.contentPage.findMany({ where: { tenantId: tenant.id, status: "PUBLISHED" }, orderBy: [{ sortOrder: "asc" }, { createdAt: "desc" }], take: 100 }),
      await tx.advertisement.findMany({ where: { tenantId: tenant.id, merchantId: null, active: true }, orderBy: [{ sortOrder: "asc" }, { createdAt: "desc" }], take: 50 }),
    ]);
    return { pages, advertisements };
  });

  // 商家与分站分开开通：
  // - 商家 = 在当前平台店铺内入驻经营（本路由），未命中总部违禁词时
  //   提交即自动通过，自动配置商家域名（默认 前缀.example.net）与
  //   独立后台（子租户+店主成员+品牌，无套餐订阅）；命中违禁词不
  //   自动通过、转人工审核（PENDING + 命中词落库）。
  // - 分站 = 独立租户 + 分站域名（默认 example.com）+ 套餐订阅 + 独立
  //   后台，走商业中心申请与付款确认，商家审核不得代开通分站。
  // 商家申请联系邮箱验证：6 位验证码发到联系邮箱（统一发信邮箱），
  // 10 分钟有效、单次使用、只存哈希。联系邮箱与已验证的账号邮箱
  // 相同时免验证码（账号邮箱本身已验证）。
  function merchantEmailCodeHash(userId: string, email: string, code: string): string {
    return hashToken(authHash(config.authHashKey, `merchant-email:${userId}:${email}:${code}`));
  }
  app.post(
    "/v1/merchant-applications/email-code",
    { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } },
    async (req) => {
      const auth = await requireUser(req, prisma);
      assertCsrf(req, auth);
      const body = z.object({ contactEmail: z.string().trim().email() }).strict().parse(req.body);
      const email = normalizeEmail(body.contactEmail);
      if (email === normalizeEmail(auth.user.email) && auth.user.emailVerifiedAt) {
        return { sent: false, alreadyVerified: true, message: "该邮箱已是你的已验证账号邮箱，无需验证码" };
      }
      const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
      await prisma.$transaction([
        prisma.authToken.updateMany({
          where: { userId: auth.user.id, purpose: "MERCHANT_EMAIL_VERIFICATION", usedAt: null },
          data: { usedAt: new Date() },
        }),
        prisma.authToken.create({
          data: {
            userId: auth.user.id,
            purpose: "MERCHANT_EMAIL_VERIFICATION",
            tokenHash: merchantEmailCodeHash(auth.user.id, email, code),
            expiresAt: new Date(Date.now() + 10 * 60 * 1000),
          },
        }),
      ]);
      await sendUnifiedEmail(prisma, config, {
        to: email,
        subject: "商家入驻邮箱验证码",
        text: `你正在申请商家入驻，联系邮箱验证码是 ${code}，10 分钟内有效。如非本人操作请忽略。`,
      });
      return { sent: true, alreadyVerified: false, message: "验证码已发送到联系邮箱，10 分钟内有效" };
    },
  );

  app.post("/v1/merchant-applications", async (req, reply) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    const body = z.object({
      name: text(120), contactName: text(80), contactEmail: z.string().trim().email(),
      contactPhone: optionalText(40), businessScope: optionalText(500), qualificationUrl: z.string().url().optional(),
      // 商家域名前缀（可选）：填 abc 分配 abc.example.net；不填按商家
      // 名称自动生成。domainSuffix 只能选总部启用的商家后缀池。
      domainPrefix: z.string().trim().min(3).max(32).optional(),
      domainSuffix: z.string().trim().min(1).max(253).optional(),
      emailCode: z.string().trim().regex(/^\d{6}$/).optional(),
    }).strict().parse(req.body);
    const contactEmail = normalizeEmail(body.contactEmail);
    const emailAlreadyVerified =
      contactEmail === normalizeEmail(auth.user.email) && Boolean(auth.user.emailVerifiedAt);
    if (!emailAlreadyVerified) {
      if (!body.emailCode) {
        throw new AppError(400, "EMAIL_CODE_REQUIRED", "请先获取并填写联系邮箱验证码");
      }
      const token = await prisma.authToken.findUnique({
        where: { tokenHash: merchantEmailCodeHash(auth.user.id, contactEmail, body.emailCode) },
      });
      if (!token || token.userId !== auth.user.id || token.purpose !== "MERCHANT_EMAIL_VERIFICATION" || token.usedAt || token.expiresAt <= new Date()) {
        throw new AppError(400, "EMAIL_CODE_INVALID", "邮箱验证码不正确或已过期，请重新获取");
      }
      const consumed = await prisma.authToken.updateMany({
        where: { id: token.id, usedAt: null },
        data: { usedAt: new Date() },
      });
      if (consumed.count !== 1) {
        throw new AppError(400, "EMAIL_CODE_INVALID", "邮箱验证码不正确或已过期，请重新获取");
      }
    }
    const [policyRow, suffixOptions, forbiddenWords] = await Promise.all([
      prisma.domainPolicy.findUnique({ where: { id: 1 } }).catch(() => null),
      loadSuffixOptions(prisma, config.domainMerchantSuffix ?? DEFAULT_MERCHANT_DOMAIN_SUFFIX, "MERCHANT"),
      prisma.forbiddenWord.findMany({ where: { enabled: true }, take: 5000 }).catch((error: any) => {
        if (error?.code === "P2021") return [];
        throw error;
      }),
    ]);
    const policy = effectivePolicy(policyRow, config.domainSystemSuffix);
    const suffix = selectSystemDomainSuffix(
      body.domainSuffix, suffixOptions,
      config.domainMerchantSuffix ?? DEFAULT_MERCHANT_DOMAIN_SUFFIX, "MERCHANT",
    );
    const explicitPrefix = body.domainPrefix
      ? assertStorePrefix(body.domainPrefix, policy.reservedWords)
      : null;
    const decision = decideMerchantAutoReview(
      { ...body, domainPrefix: explicitPrefix ?? deriveMerchantDomainPrefix(body.name) },
      forbiddenWords,
    );
    const { domainPrefix: _ignoredPrefix, domainSuffix: _ignoredSuffix, emailCode: _ignoredCode, ...applicationBody } = body;
    applicationBody.contactEmail = contactEmail;
    let result;
    try {
      result = await withTenantTransaction(prisma, tenant.id, async (tx) => {
        const active = await tx.merchantApplication.findFirst({
          where: { tenantId: tenant.id, userId: auth.user.id, status: { in: ["PENDING", "APPROVED", "FROZEN"] } },
        });
        if (active) throw conflict("你已在本店提交商家入驻申请或已入驻，请勿重复申请；如需开通分站请到「我的分站」申请");
        // 域名预留：显式前缀被占用直接冲突（不静默改名）；自动前缀
        // 冲突时派生可用前缀。hostname 唯一索引为并发兜底。
        let prefix = explicitPrefix ?? deriveMerchantDomainPrefix(body.name);
        let hostname = `${prefix}.${suffix}`;
        for (let attempt = 1; attempt <= 20; attempt += 1) {
          const [domainTaken, merchantTaken, applicationTaken] = await Promise.all([
            tx.tenantDomain.findUnique({ where: { hostname }, select: { id: true } }),
            tx.merchant.findFirst({ where: { hostname }, select: { id: true } }),
            tx.merchantApplication.findFirst({ where: { hostname }, select: { id: true } }),
          ]);
          if (!domainTaken && !merchantTaken && !applicationTaken) break;
          if (explicitPrefix) throw conflict(`商家域名「${hostname}」已被占用，请换一个域名前缀`);
          if (attempt === 20) throw conflict("商家域名自动分配失败，请填写域名前缀后重试");
          prefix = `${deriveMerchantDomainPrefix(body.name).slice(0, 28)}-${attempt + 1}`;
          hostname = `${prefix}.${suffix}`;
        }
        const application = await tx.merchantApplication.create({
          data: {
            tenantId: tenant.id,
            userId: auth.user.id,
            ...applicationBody,
            domainPrefix: prefix,
            domainSuffix: suffix,
            hostname,
            contactEmailVerifiedAt: new Date(),
            reviewMode: decision.reviewMode,
            matchedForbiddenWords: decision.hits.length ? decision.hits.map((hit) => ({ ...hit })) : undefined,
            // 直接拦截：申请直接拒绝（不回显命中词）；其余命中保持待审/自动通过。
            status: decision.action === "BLOCK" ? "REJECTED" : "PENDING",
            reviewNote: decision.action === "BLOCK" ? "申请资料命中直接拦截规则" : undefined,
          },
        });
        if (!decision.autoApprove) {
          return { application, merchant: null, shop: null };
        }
        // 未命中违禁词：同事务自动通过并生成域名与独立后台。
        return reviewMerchantApplication(tx, {
          tenantId: tenant.id,
          parentTenant: tenant,
          application,
          status: "APPROVED",
          reviewNote: decision.hits.length ? "系统自动审核通过（命中标记风险词，已记录）" : "系统自动审核通过（未命中违禁词）",
          reviewerUserId: null,
          applicantEmail: auth.user.email,
          wildcardSslReady: config.wildcardSslReady,
        });
      });
    } catch (error) {
      if ((error as { code?: string }).code === "P2002") {
        throw conflict("商家域名已被占用或申请已提交，请刷新后重试");
      }
      throw error;
    }
    const { application, merchant, shop } = result;
    const sslCheck = await applyAutoDomainSslForShop(prisma, shop, {
      certPath: config.wildcardSslCertPath ?? null,
      declaredReady: config.wildcardSslReady,
      actorId: auth.user.id,
    });
    const { matchedForbiddenWords: _hits, ...publicApplication } = application;
    return reply.code(201).send({
      ...publicApplication,
      scope: "MERCHANT_IN_PLATFORM",
      autoApproved: decision.autoApprove,
      // 命中词原文只供管理员核对，不回显给申请人（防拆字绕过试探）。
      matchedForbiddenWordCount: decision.hits.length,
      merchant: merchant ? serializeMerchant(merchant) : null,
      shop: shop
        ? { ...shop, sslStatus: sslCheck?.status ?? "PENDING", sslDetail: sslCheck?.detail ?? null }
        : shop,
      domainConfig: application.domainPrefix && application.domainSuffix
        ? buildDomainPoolConfig({
            prefix: application.domainPrefix,
            suffix: application.domainSuffix,
            cnameTarget: config.domainCnameTarget ?? null,
            purpose: "MERCHANT",
          })
        : null,
      message: decision.action === "BLOCK"
        ? "申请资料不符合平台经营规范，未能通过，请调整经营内容后重新申请"
        : decision.action === "REQUIRE_QUALIFICATION"
          ? "申请涉及需资质经营类目，请补充经营资质后等待管理员审核"
          : decision.autoApprove
            ? `商家申请已自动通过，商家域名 ${application.hostname} 与独立后台已生成`
            : "申请资料命中违禁词，已转人工审核，请等待管理员处理",
    });
  });

  // 本人在当前店铺的商家入驻申请（只看自己，不跨店、不含分站申请）。
  app.get("/v1/merchant-applications/mine", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    const items = await withTenantTransaction(prisma, tenant.id, (tx) => tx.merchantApplication.findMany({
      where: { tenantId: tenant.id, userId: auth.user.id }, orderBy: { createdAt: "desc" }, take: 20,
    }));
    return {
      items: items.map((item: any) => {
        const { matchedForbiddenWords: _hits, ...rest } = item;
        return { ...rest, scope: "MERCHANT_IN_PLATFORM", backendUrl: item.hostname && item.status === "APPROVED" ? `http://${item.hostname}/merchant-admin` : null };
      }),
    };
  });

  app.get("/v1/messages/mine", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    const items = await withTenantTransaction(prisma, tenant.id, (tx) => tx.userMessage.findMany({
      where: { tenantId: tenant.id, OR: [{ userId: auth.user.id }, { email: auth.user.email }] },
      orderBy: { createdAt: "desc" }, take: 100,
    }));
    return { items, unread: items.filter((item) => !item.readAt).length };
  });

  app.post("/v1/messages/read-all", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    const result = await withTenantTransaction(prisma, tenant.id, (tx) => tx.userMessage.updateMany({
      where: { tenantId: tenant.id, readAt: null, OR: [{ userId: auth.user.id }, { email: auth.user.email }] },
      data: { readAt: new Date() },
    }));
    return { updated: result.count };
  });

  // 通知中心「清空」：只删本人在本店的站内消息（按 userId/邮箱
  // 归属），不影响他人与其它店铺；已读/未读一并清除。
  app.post("/v1/messages/clear", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    const result = await withTenantTransaction(prisma, tenant.id, (tx) => tx.userMessage.deleteMany({
      where: { tenantId: tenant.id, OR: [{ userId: auth.user.id }, { email: auth.user.email }] },
    }));
    return { deleted: result.count };
  });

  app.get("/v1/admin/business-center", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const [merchantApplications, contentPages, advertisements, financeLedger, warehouses, apiKeys, webhookEndpoints, messages] = await withTenantTransaction(prisma, tenant.id, async (tx) => [
      await tx.merchantApplication.findMany({ where: { tenantId: tenant.id }, orderBy: { createdAt: "desc" }, take: 100 }),
      await tx.contentPage.findMany({ where: { tenantId: tenant.id }, orderBy: [{ sortOrder: "asc" }, { createdAt: "desc" }], take: 100 }),
      await tx.advertisement.findMany({ where: { tenantId: tenant.id, merchantId: null }, orderBy: [{ sortOrder: "asc" }, { createdAt: "desc" }], take: 100 }),
      await tx.financeLedgerEntry.findMany({ where: { tenantId: tenant.id }, orderBy: { createdAt: "desc" }, take: 100 }),
      await tx.warehouse.findMany({ where: { tenantId: tenant.id }, orderBy: { createdAt: "desc" }, take: 100 }),
      await tx.apiKey.findMany({ where: { tenantId: tenant.id }, orderBy: { createdAt: "desc" }, take: 100, select: { id: true, name: true, keyPrefix: true, scopes: true, active: true, expiresAt: true, lastUsedAt: true, createdAt: true } }),
      await tx.webhookEndpoint.findMany({ where: { tenantId: tenant.id }, orderBy: { createdAt: "desc" }, take: 100, select: { id: true, name: true, url: true, events: true, active: true, lastStatus: true, createdAt: true } }),
      await tx.userMessage.findMany({ where: { tenantId: tenant.id }, orderBy: { createdAt: "desc" }, take: 100 }),
    ]);
    const incomeMinor = financeLedger.filter((x) => x.type === "INCOME").reduce((s, x) => s + x.amountMinor, 0);
    const expenseMinor = financeLedger.filter((x) => x.type === "EXPENSE").reduce((s, x) => s + x.amountMinor, 0);
    return { merchantApplications: merchantApplications.map((item: any) => ({ ...item, scope: "MERCHANT_IN_PLATFORM" })), contentPages, advertisements, financeLedger, financeSummary: { incomeMinor, expenseMinor, netMinor: incomeMinor - expenseMinor }, warehouses, apiKeys, webhookEndpoints, messages };
  });

  const create = (path: string, schema: z.ZodTypeAny, handler: (tx: any, tenantId: string, body: any, userId: string) => Promise<any>) => {
    app.post(path, async (req, reply) => {
      const auth = await requireUser(req, prisma);
      assertCsrf(req, auth);
      const tenant = await resolveTenant(req, prisma, config);
      await requireTenantPermission(prisma, tenant, auth, "settings.manage");
      const body = schema.parse(req.body);
      const item = await withTenantTransaction(prisma, tenant.id, (tx) => handler(tx, tenant.id, body, auth.user.id));
      await writeTenantAudit(prisma, tenant.id, auth.user.id, "business_center.created", path, item.id ?? tenant.id);
      return reply.code(201).send(item);
    });
  };

  create("/v1/admin/business-center/content-pages", z.object({ slug: text(80), title: text(160), category: text(60).default("公告"), content: text(20000), status: z.enum(["PUBLISHED", "DRAFT", "OFFLINE"]).default("PUBLISHED"), sortOrder: z.number().int().default(0) }),
    (tx, tenantId, body) => tx.contentPage.upsert({ where: { tenantId_slug: { tenantId, slug: body.slug } }, create: { tenantId, ...body }, update: body }));
  // 广告图片只能直接上传：只接受本店直传资产 id，跳转链接保留填写。
  create("/v1/admin/business-center/advertisements", z.object({ title: text(160), placement: text(60).default("首页"), imageAssetId: z.string().trim().min(1).max(128).optional(), linkUrl: z.string().url().optional(), startsAt: z.string().datetime().optional(), endsAt: z.string().datetime().optional(), sortOrder: z.number().int().min(-100000).max(100000).default(0), active: z.boolean().default(true) }).strict(),
    async (tx, tenantId, body) => {
      const { imageAssetId, ...rest } = body;
      const imageUrl = imageAssetId ? await resolveTenantImageUrl(tx, tenantId, imageAssetId) : undefined;
      return tx.advertisement.create({ data: { tenantId, ...rest, startsAt: rest.startsAt ? new Date(rest.startsAt) : null, endsAt: rest.endsAt ? new Date(rest.endsAt) : null, imageUrl } });
    });

  // 内容与广告完整处理：已发布内容可编辑/下线/删除，广告可编辑/停用/删除。
  // 全部按当前租户隔离，他店记录返回 404；写操作带审计。
  const contentPageSchema = z.object({
    slug: text(80), title: text(160), category: text(60),
    content: text(20000), status: z.enum(["PUBLISHED", "DRAFT", "OFFLINE"]),
    sortOrder: z.number().int().min(-100000).max(100000),
  });
  app.patch("/v1/admin/business-center/content-pages/:id", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const params = z.object({ id: text(128) }).parse(req.params);
    const body = contentPageSchema.partial().strict().parse(req.body);
    if (Object.keys(body).length === 0) throw new AppError(400, "EMPTY_UPDATE", "没有要保存的修改");
    const item = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.contentPage.findFirst({ where: { id: params.id, tenantId: tenant.id } });
      if (!existing) throw notFound("内容不存在");
      if (body.slug && body.slug !== existing.slug) {
        const dup = await tx.contentPage.findFirst({ where: { tenantId: tenant.id, slug: body.slug, id: { not: existing.id } } });
        if (dup) throw conflict("该标识已被其它内容使用，请换一个标识");
      }
      return tx.contentPage.update({ where: { id: existing.id }, data: body });
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "content_page.updated", "ContentPage", item.id, { status: item.status, slug: item.slug });
    return item;
  });
  app.delete("/v1/admin/business-center/content-pages/:id", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const params = z.object({ id: text(128) }).parse(req.params);
    const item = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.contentPage.findFirst({ where: { id: params.id, tenantId: tenant.id } });
      if (!existing) throw notFound("内容不存在");
      await tx.contentPage.delete({ where: { id: existing.id } });
      return existing;
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "content_page.deleted", "ContentPage", item.id, { slug: item.slug, title: item.title });
    return { deleted: true, id: item.id };
  });
  const advertisementUpdateSchema = z.object({
    title: text(160), placement: text(60),
    imageAssetId: z.string().trim().min(1).max(128).nullable(),
    linkUrl: z.string().url().nullable(), active: z.boolean(),
    startsAt: z.string().datetime().nullable(), endsAt: z.string().datetime().nullable(),
    sortOrder: z.number().int().min(-100000).max(100000),
  }).partial().strict();
  app.patch("/v1/admin/business-center/advertisements/:id", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const params = z.object({ id: text(128) }).parse(req.params);
    const body = advertisementUpdateSchema.parse(req.body);
    if (Object.keys(body).length === 0) throw new AppError(400, "EMPTY_UPDATE", "没有要保存的修改");
    const item = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.advertisement.findFirst({ where: { id: params.id, tenantId: tenant.id, merchantId: null } });
      if (!existing) throw notFound("广告不存在");
      const { imageAssetId, ...rest } = body;
      const imageUrl = imageAssetId === undefined ? undefined
        : imageAssetId === null ? null
        : await resolveTenantImageUrl(tx, tenant.id, imageAssetId);
      return tx.advertisement.update({ where: { id: existing.id }, data: { ...rest, startsAt: rest.startsAt === undefined ? undefined : rest.startsAt ? new Date(rest.startsAt) : null, endsAt: rest.endsAt === undefined ? undefined : rest.endsAt ? new Date(rest.endsAt) : null, imageUrl } });
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "advertisement.updated", "Advertisement", item.id, { active: item.active, placement: item.placement });
    return item;
  });
  app.delete("/v1/admin/business-center/advertisements/:id", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const params = z.object({ id: text(128) }).parse(req.params);
    const item = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.advertisement.findFirst({ where: { id: params.id, tenantId: tenant.id, merchantId: null } });
      if (!existing) throw notFound("广告不存在");
      await tx.advertisement.delete({ where: { id: existing.id } });
      return existing;
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "advertisement.deleted", "Advertisement", item.id, { title: item.title });
    return { deleted: true, id: item.id };
  });
  create("/v1/admin/business-center/finance-ledger", z.object({ type: z.enum(["INCOME", "EXPENSE", "REFUND", "COMMISSION", "SETTLEMENT", "WITHDRAWAL", "ADJUSTMENT"]), category: text(80), amountMinor: z.number().int().positive(), currency: z.string().length(3).default("CNY"), reference: optionalText(160), note: optionalText(500) }),
    (tx, tenantId, body, userId) => tx.financeLedgerEntry.create({ data: { tenantId, ...body, createdBy: userId } }));
  create("/v1/admin/business-center/warehouses", z.object({ name: text(120), address: optionalText(300), manager: optionalText(80), active: z.boolean().default(true) }),
    (tx, tenantId, body) => tx.warehouse.create({ data: { tenantId, ...body } }));
  create("/v1/admin/business-center/api-keys", z.object({ name: text(120), scopes: text(500).default("products.read,orders.read") }),
    async (tx, tenantId, body) => {
      const plain = `llx_${randomBytes(24).toString("base64url")}`;
      const item = await tx.apiKey.create({ data: { tenantId, name: body.name, scopes: body.scopes, keyPrefix: plain.slice(0, 12), keyHash: createHash("sha256").update(plain).digest("hex") } });
      return { ...item, keyHash: undefined, plainKey: plain, warning: "密钥只显示一次，请立即保存" };
    });
  // Webhook 端点：URL 创建时做 SSRF 同步校验（协议/主机名/IP 字面量/
  // 端口），投递时再做 DNS 全量校验与 IP 钉住。签名密钥未提供时
  // 自动生成并只回显一次；响应永不包含加密后的密钥。
  const webhookSchema = z.object({
    name: text(120),
    url: z.string().trim().min(1).max(2048),
    events: text(500).default("order.created,payment.succeeded"),
    secret: z.string().min(16).max(300).optional(),
    active: z.boolean().default(true),
  });
  function assertWebhookUrl(url: string): void {
    try {
      validateTenantWebhookUrl(url, config);
    } catch (error) {
      if (error instanceof OutboundBlockedError) {
        throw new AppError(400, "WEBHOOK_URL_BLOCKED", error.message);
      }
      throw error;
    }
  }
  app.post("/v1/admin/business-center/webhooks", async (req, reply) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const body = webhookSchema.parse(req.body);
    assertWebhookUrl(body.url);
    const plainSecret = body.secret ?? `whsec_${randomBytes(32).toString("base64url")}`;
    const item = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.webhookEndpoint.create({
        data: {
          tenantId: tenant.id,
          name: body.name,
          url: body.url,
          events: body.events,
          active: body.active,
          encryptedSecret: encryptSecret(plainSecret, config.dataEncryptionKeyring, "webhook-secret"),
        },
      }),
    );
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "business_center.created", "/v1/admin/business-center/webhooks", item.id);
    const { encryptedSecret: _encrypted, ...safeItem } = item;
    return reply.code(201).send({
      ...safeItem,
      hasSecret: true,
      ...(body.secret
        ? {}
        : { plainSecret, warning: "签名密钥只显示一次，请立即保存并配置到接收方验签" }),
    });
  });

  app.patch("/v1/admin/business-center/webhooks/:id", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const params = z.object({ id: text(128) }).parse(req.params);
    const body = webhookSchema.partial().parse(req.body);
    if (body.url) assertWebhookUrl(body.url);
    const item = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.webhookEndpoint.findFirst({
        where: { id: params.id, tenantId: tenant.id },
      });
      if (!existing) throw notFound("Webhook 端点不存在");
      return tx.webhookEndpoint.update({
        where: { id: existing.id },
        data: {
          name: body.name,
          url: body.url,
          events: body.events,
          active: body.active,
          encryptedSecret: body.secret
            ? encryptSecret(body.secret, config.dataEncryptionKeyring, "webhook-secret")
            : undefined,
        },
      });
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "business_center.updated", "/v1/admin/business-center/webhooks", item.id);
    const { encryptedSecret, ...safeItem } = item;
    return { ...safeItem, hasSecret: Boolean(encryptedSecret) };
  });
  create("/v1/admin/business-center/messages", z.object({ email: z.string().trim().email(), category: text(60).default("系统通知"), title: text(160), content: text(5000) }),
    (tx, tenantId, body) => tx.userMessage.create({ data: { tenantId, ...body } }));

  app.patch("/v1/admin/business-center/merchant-applications/:id", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const params = z.object({ id: text(128) }).parse(req.params);
    const body = z.object({
      status: z.enum(["PENDING", "APPROVED", "REJECTED", "FROZEN"]),
      reviewNote: optionalText(500),
      commissionRateBps: z.number().int().min(0).max(10000).optional(),
    }).parse(req.body);
    const { application: item, merchant, shop } = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.merchantApplication.findFirst({ where: { id: params.id, tenantId: tenant.id } });
      if (!existing) throw notFound("商家申请不存在");
      const applicant = existing.userId
        ? await tx.user.findUnique({ where: { id: existing.userId }, select: { email: true } })
        : null;
      return reviewMerchantApplication(tx, {
        tenantId: tenant.id,
        parentTenant: tenant,
        application: existing,
        status: body.status,
        reviewNote: body.reviewNote,
        commissionRateBps: body.commissionRateBps,
        reviewerUserId: auth.user.id,
        applicantEmail: applicant?.email ?? existing.contactEmail,
        wildcardSslReady: config.wildcardSslReady,
      });
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "merchant_application.reviewed", "MerchantApplication", item.id, {
      status: item.status,
      merchantId: merchant?.id ?? null,
      commissionRateBps: merchant?.commissionRateBps ?? null,
    });
    const sslCheck = await applyAutoDomainSslForShop(prisma, shop, {
      certPath: config.wildcardSslCertPath ?? null,
      declaredReady: config.wildcardSslReady,
      actorId: auth.user.id,
    });
    return {
      ...item,
      scope: "MERCHANT_IN_PLATFORM",
      merchant: merchant ? serializeMerchant(merchant) : null,
      shop: shop
        ? { ...shop, sslStatus: sslCheck?.status ?? "PENDING", sslDetail: sslCheck?.detail ?? null }
        : shop,
    };
  });

  app.patch("/v1/admin/business-center/:kind/:id/toggle", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const params = z.object({ kind: z.enum(["advertisements", "warehouses", "api-keys", "webhooks"]), id: text(128) }).parse(req.params);
    const body = z.object({ active: z.boolean() }).parse(req.body);
    return withTenantTransaction(prisma, tenant.id, async (tx) => {
      const model: any = params.kind === "advertisements" ? tx.advertisement : params.kind === "warehouses" ? tx.warehouse : params.kind === "api-keys" ? tx.apiKey : tx.webhookEndpoint;
      const existing = await model.findFirst({ where: { id: params.id, tenantId: tenant.id } });
      if (!existing) throw notFound("记录不存在");
      return model.update({ where: { id: existing.id }, data: { active: body.active } });
    });
  });
}
