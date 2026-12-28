import { resolveTxt } from "node:dns/promises";
import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  assertCsrf,
  requirePlatformPermission,
  requireTenantPermission,
  requireUser,
  writePlatformAudit,
  writeTenantAudit,
} from "../auth.js";
import type { ApiConfig } from "../config.js";
import { withTenantTransaction } from "../db.js";
import {
  assertHostname,
  effectivePolicy,
  generateVerificationToken,
  hashVerificationToken,
  initialDomainStatus,
  isLocalHostname,
  isUnderSuffix,
  isVerificationTokenExpired,
  statusAfterVerification,
  txtRecordsMatchTokenHash,
  verificationTxtHost,
} from "../domain-service.js";
import { badRequest, conflict, notFound } from "../errors.js";
import { settlementSummary } from "../reseller-service.js";
import {
  buildObjectKey,
  createUploadUrl,
  normalizeContentType,
  sanitizeFilename,
  useLocalStorage,
  validateUpload,
} from "../storage-service.js";
import { finalizeStorageAsset } from "../storage-finalize.js";
import { resolveTenantImageUrl } from "../tenant-image-asset.js";
import { resolveHostShopContext, resolveTenant } from "../tenant.js";

const brandSchema = z.object({
  brandName: z.string().trim().min(1).max(120),
  // Logo / 背景图只能直接上传：只接受本店直传资产 id（null 表示清除），
  // 不接受图片链接；strict 拒绝 logoUrl 等未知字段。
  logoAssetId: z.string().trim().min(1).max(128).nullable().optional(),
  backgroundAssetId: z.string().trim().min(1).max(128).nullable().optional(),
  primaryColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).default("#7c3aed"),
  accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).default("#22d3ee"),
  backgroundColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).default("#070b1a"),
  supportEmail: z.string().email().nullable().optional(),
  senderName: z.string().trim().max(120).nullable().optional(),
  senderEmail: z.string().email().nullable().optional(),
  footerTitle: z.string().trim().max(120).nullable().optional(),
  footerText: z.string().trim().max(500).nullable().optional(),
  footerNotice: z.string().trim().max(500).nullable().optional(),
  theme: z.enum(["dark", "light"]).default("light"),
  template: z.enum(["simple", "classic", "gradient", "photo", "showcase"]).default("simple"),
  // 背景仅保留内置渐变预设；自定义背景图走 backgroundAssetId 直接上传。
  backgroundImageUrl: z
    .string()
    .regex(/^linear-gradient\(135deg,#[0-9a-fA-F]{6},#[0-9a-fA-F]{6}\)$/)
    .nullable()
    .optional(),
  backgroundOverlay: z.number().int().min(0).max(90).default(0),
  customCss: z.string().max(10000).nullable().optional(),
}).strict();

const catalogSchema = z.object({
  sourceProductId: z.string().min(1).max(128).optional(),
  sku: z.string().trim().min(1).max(120),
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(5000).optional(),
  kind: z.enum(["PHYSICAL", "DIGITAL_FILE", "CARD_KEY", "MEMBERSHIP", "SERVICE"]),
  fulfillmentMode: z.enum(["AUTO", "MANUAL", "SUPPLIER_API"]),
  wholesaleMinor: z.number().int().nonnegative(),
  suggestedMinor: z.number().int().nonnegative(),
  currency: z.string().trim().toUpperCase().length(3).default("CNY"),
  stock: z.number().int().nonnegative().nullable().optional(),
  imageUrl: z.string().url().max(2000).optional(),
  active: z.boolean().default(true),
});

export function registerMultitenantRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  config: ApiConfig,
): void {
  // 按 Host 识别店铺类型：商家域名/分站域名/主站/未绑定/已停用。
  // 未绑定与冻结明确返回，前台据此显示提示页，不回落主站。
  app.get("/v1/host-context", async (req) => {
    const host = await resolveHostShopContext(req, prisma);
    return {
      kind: host.kind,
      hostname: host.hostname,
      shopName: host.merchant?.name ?? host.tenant?.name ?? null,
      tenantSlug: host.tenant?.slug ?? null,
      merchant: host.merchant
        ? {
            id: host.merchant.id,
            name: host.merchant.name,
            announcement: host.merchant.announcement,
            logoUrl: host.merchant.logoUrl,
            businessScope: host.merchant.businessScope,
          }
        : null,
      message: host.message,
      seo: host.seo,
    };
  });

  app.get("/v1/store/brand", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const host = await resolveHostShopContext(req, prisma);
    const brand = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.tenantBrand.findUnique({ where: { tenantId: tenant.id } }),
    );
    if (host.merchant) {
      return {
        tenant: { name: host.merchant.name, slug: tenant.slug, mode: tenant.mode },
        brand: {
          ...(brand ?? {}),
          brandName: host.merchant.name,
          // 商家未设置自有 logo 时不借用主站品牌图，前台以店名首字占位。
          logoUrl: host.merchant.logoUrl ?? null,
          footerTitle: host.merchant.footerTitle ?? null,
          footerText: host.merchant.footerText ?? null,
          footerNotice: host.merchant.footerNotice ?? null,
        },
      };
    }
    return {
      tenant: { name: tenant.name, slug: tenant.slug, mode: tenant.mode },
      brand: brand ?? {
        brandName: tenant.name,
        logoUrl: null,
        primaryColor: "#7c3aed",
        accentColor: "#22d3ee",
        backgroundColor: "#ffffff",
        supportEmail: null,
        senderName: tenant.name,
        senderEmail: null,
        footerTitle: null,
        footerText: null,
        footerNotice: null,
        theme: "light",
        template: "simple",
        backgroundImageUrl: null,
        backgroundOverlay: 0,
        customCss: null,
      },
    };
  });

  app.get("/v1/admin/brand", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const [brand, domains] = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const brandRow = await tx.tenantBrand.findUnique({ where: { tenantId: tenant.id } });
      const domainRows = await tx.tenantDomain.findMany({
        where: { tenantId: tenant.id },
        orderBy: { createdAt: "asc" },
      });
      return [brandRow, domainRows] as const;
    });
    return {
      tenant: { id: tenant.id, name: tenant.name, slug: tenant.slug, mode: tenant.mode },
      brand,
      // 不回显明文令牌/令牌哈希。
      domains: domains.map(({ verificationToken: _t, verificationTokenHash: _h, ...domain }) => domain),
    };
  });

  app.put("/v1/admin/brand", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const body = brandSchema.parse(req.body);
    const { logoAssetId, backgroundAssetId, ...rest } = body;
    const brand = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.tenantBrand.findUnique({ where: { tenantId: tenant.id } });
      const logoUrl = logoAssetId === undefined
        ? existing?.logoUrl ?? null
        : logoAssetId === null
          ? null
          : await resolveTenantImageUrl(tx, tenant.id, logoAssetId);
      const backgroundImageUrl = backgroundAssetId
        ? await resolveTenantImageUrl(tx, tenant.id, backgroundAssetId)
        : backgroundAssetId === null
          ? null
          : rest.backgroundImageUrl === undefined
            ? existing?.backgroundImageUrl ?? null
            : rest.backgroundImageUrl;
      const data = { ...rest, logoUrl, backgroundImageUrl };
      return tx.tenantBrand.upsert({
        where: { tenantId: tenant.id },
        update: data,
        create: { tenantId: tenant.id, ...data },
      });
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "brand.updated", "TenantBrand", brand.id);
    return brand;
  });

  /* 品牌图片直接上传（settings.manage，与品牌设置同一权限） */
  app.post(
    "/v1/admin/brand/images/uploads",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (req) => {
      const auth = await requireUser(req, prisma);
      assertCsrf(req, auth);
      const tenant = await resolveTenant(req, prisma, config);
      await requireTenantPermission(prisma, tenant, auth, "settings.manage");
      const body = z
        .object({
          filename: z.string().trim().min(1).max(255),
          contentType: z.string().trim().min(1).max(120),
          sizeBytes: z.number().int().positive().max(10 * 1024 * 1024, "品牌图片不能超过 10 MB"),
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
      const asset = await withTenantTransaction(prisma, tenant.id, (tx) =>
        tx.storageAsset.create({
          data: {
            tenantId: tenant.id,
            kind: "IMAGE",
            visibility: "PUBLIC",
            status: "PENDING",
            bucket: useLocalStorage(config) ? "local-storage" : config.s3Bucket,
            objectKey: buildObjectKey({ tenantId: tenant.id, kind: "IMAGE", filename }),
            originalName: filename,
            contentType,
            sizeBytes: body.sizeBytes,
            createdById: auth.user.id,
          },
        }),
      );
      const uploadUrl = await createUploadUrl(config, asset);
      return { asset: { id: asset.id }, uploadUrl, method: "PUT", expiresInSeconds: 900 };
    },
  );

  app.post(
    "/v1/admin/brand/images/complete",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (req) => {
      const auth = await requireUser(req, prisma);
      assertCsrf(req, auth);
      const tenant = await resolveTenant(req, prisma, config);
      await requireTenantPermission(prisma, tenant, auth, "settings.manage");
      const body = z.object({ assetId: z.string().min(1).max(128) }).strict().parse(req.body);
      const asset = await withTenantTransaction(prisma, tenant.id, (tx) =>
        tx.storageAsset.findFirst({ where: { id: body.assetId, tenantId: tenant.id } }),
      );
      if (!asset) throw notFound("品牌图片不存在");
      const finalized = await finalizeStorageAsset(prisma, config, asset);
      if (!finalized.publicUrl) throw badRequest("品牌图片上传未完成，请重新上传");
      return { assetId: finalized.id, publicUrl: finalized.publicUrl };
    },
  );

  app.patch("/v1/admin/tenant-mode", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const body = z
      .object({
        mode: z.enum(["INDEPENDENT", "RESELLER", "WHITE_LABEL"]),
        name: z.string().trim().min(1).max(120).optional(),
      })
      .parse(req.body);
    const updated = await prisma.tenant.update({
      where: { id: tenant.id },
      data: { mode: body.mode, name: body.name },
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "tenant.mode_updated", "Tenant", tenant.id, {
      mode: updated.mode,
    });
    return { id: updated.id, name: updated.name, slug: updated.slug, mode: updated.mode };
  });

  // 兼容旧接口：与域名中心共用同一套哈希令牌逻辑，不再保存/回显明文令牌。
  // 新功能（审核/冻结/主域名/SEO 等）请使用 /v1/domain-center。
  app.post("/v1/admin/domains", async (req, reply) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const body = z.object({ hostname: z.string().trim().min(1).max(253) }).parse(req.body);
    const hostname = assertHostname(body.hostname);
    if (isLocalHostname(hostname)) throw badRequest("不能绑定本地域名");
    const policyRow = await prisma.domainPolicy.findUnique({ where: { id: 1 } });
    const policy = effectivePolicy(policyRow, config.domainSystemSuffix);
    if (isUnderSuffix(hostname, policy.systemDomainSuffix)) {
      throw badRequest("该域名位于平台系统域名之下，请通过系统二级域名分配获得");
    }
    const existing = await prisma.tenantDomain.findUnique({ where: { hostname } });
    if (existing && existing.tenantId !== tenant.id) {
      throw conflict("该域名已被其他店铺绑定，如需转移请由原店铺发起转移申请");
    }
    if (existing?.domainStatus === "ACTIVE" && existing.verificationStatus === "VERIFIED") {
      throw conflict("该域名已绑定并激活");
    }
    if (existing?.domainStatus === "FROZEN") throw badRequest("该域名处于冻结状态，请联系总部处理");
    const token = generateVerificationToken();
    const status = initialDomainStatus(policy);
    const data = {
      domainType: "CUSTOM" as const,
      domainStatus: status,
      verificationStatus: "PENDING" as const,
      verified: false,
      verifiedAt: null,
      activatedAt: null,
      isPrimary: false,
      verificationToken: null,
      verificationTokenHash: hashVerificationToken(token),
      verificationTokenExpiresAt: new Date(Date.now() + policy.verificationTokenTtlHours * 3_600_000),
      verificationMethod: "DNS_TXT",
      requestedByUserId: auth.user.id,
      unboundAt: null,
    };
    const domain = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const row = existing
        ? await tx.tenantDomain.update({ where: { id: existing.id }, data })
        : await tx.tenantDomain.create({ data: { tenantId: tenant.id, hostname, ...data } });
      await tx.domainEvent.create({
        data: {
          tenantId: tenant.id,
          domainId: row.id,
          eventType: existing ? "RE_REQUESTED" : "REQUESTED",
          actorId: auth.user.id,
          fromStatus: existing?.domainStatus ?? null,
          toStatus: status,
          detail: { hostname, via: "legacy_admin_domains" },
        },
      });
      return row;
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "domain.added", "TenantDomain", domain.id, {
      hostname: domain.hostname,
    });
    const { verificationToken: _t, verificationTokenHash: _h, ...publicDomain } = domain;
    return reply.code(201).send({
      ...publicDomain,
      dnsRecord: { type: "TXT", host: verificationTxtHost(domain.hostname), value: token },
    });
  });

  app.post("/v1/admin/domains/:domainId/verify", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const params = z.object({ domainId: z.string().min(1).max(128) }).parse(req.params);
    const domain = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.tenantDomain.findFirst({ where: { id: params.domainId, tenantId: tenant.id } }),
    );
    if (!domain) throw notFound("域名不存在");
    const { verificationToken: _t, verificationTokenHash: _h, ...publicDomain } = domain;
    if (domain.verificationStatus === "VERIFIED" && domain.domainStatus === "ACTIVE") return publicDomain;
    if (!domain.verificationTokenHash) throw badRequest("域名缺少验证令牌，请重新添加域名签发令牌");
    if (isVerificationTokenExpired(domain.verificationTokenExpiresAt)) {
      throw badRequest("验证令牌已过期，请重新添加域名签发令牌");
    }
    let records: string[][] = [];
    try {
      records = await resolveTxt(verificationTxtHost(domain.hostname));
    } catch {
      records = [];
    }
    const matched = txtRecordsMatchTokenHash(records, domain.verificationTokenHash);
    const now = new Date();
    if (!matched) {
      await withTenantTransaction(prisma, tenant.id, (tx) =>
        tx.tenantDomain.update({
          where: { id: domain.id },
          data: { lastCheckedAt: now, verificationStatus: "FAILED" },
        }),
      );
      throw badRequest(
        `DNS TXT 验证未通过，请在 ${verificationTxtHost(domain.hostname)} 添加验证记录后重试`,
      );
    }
    const nextStatus = statusAfterVerification(domain.domainStatus);
    const updated = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const row = await tx.tenantDomain.update({
        where: { id: domain.id },
        data: {
          verified: true,
          verificationStatus: "VERIFIED",
          verifiedAt: now,
          lastCheckedAt: now,
          domainStatus: nextStatus,
          activatedAt: nextStatus === "ACTIVE" ? (domain.activatedAt ?? now) : domain.activatedAt,
          verificationTokenHash: null,
          verificationTokenExpiresAt: null,
        },
      });
      await tx.domainEvent.create({
        data: {
          tenantId: tenant.id,
          domainId: domain.id,
          eventType: "VERIFIED",
          actorId: auth.user.id,
          fromStatus: domain.domainStatus,
          toStatus: nextStatus,
          detail: { via: "legacy_admin_domains" },
        },
      });
      return row;
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "domain.verified", "TenantDomain", domain.id);
    const { verificationToken: _t2, verificationTokenHash: _h2, ...result } = updated;
    return result;
  });

  app.get("/v1/catalog/central", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "products.read");
    const items = await prisma.centralCatalogProduct.findMany({
      where: { active: true },
      orderBy: { createdAt: "asc" },
    });
    const listings = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.resellerListing.findMany({ where: { tenantId: tenant.id } }),
    );
    return {
      items: items.map((item) => ({
        ...item,
        selected: listings.some((listing) => listing.catalogProductId === item.id && listing.active),
      })),
    };
  });

  app.post("/v1/admin/catalog/central", async (req, reply) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    requirePlatformPermission(auth, "platform.tenants.manage");
    const tenant = await resolveTenant(req, prisma, config);
    const body = catalogSchema.parse(req.body);
    const item = await prisma.centralCatalogProduct.upsert({
      where: { ownerTenantId_sku: { ownerTenantId: tenant.id, sku: body.sku } },
      update: body,
      create: { ownerTenantId: tenant.id, ...body },
    });
    await writePlatformAudit(prisma, auth.user.id, "central_catalog.saved", "CentralCatalogProduct", item.id);
    return reply.code(201).send(item);
  });

  app.post("/v1/reseller/listings", async (req, reply) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "products.manage");
    if (tenant.mode !== "RESELLER" && tenant.mode !== "WHITE_LABEL") {
      throw badRequest("只有分销店铺或白标店铺可以从中央目录选品");
    }
    const body = z
      .object({
        catalogProductId: z.string().min(1).max(128),
        salePriceMinor: z.number().int().nonnegative(),
        commissionBps: z.number().int().min(0).max(10000).default(0),
      })
      .parse(req.body);
    const catalogProduct = await prisma.centralCatalogProduct.findFirst({
      where: { id: body.catalogProductId, active: true },
    });
    if (!catalogProduct) throw notFound("中央目录商品不存在");
    if (body.salePriceMinor < catalogProduct.wholesaleMinor) {
      throw badRequest("分销售价不能低于批发价");
    }
    const listing = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.resellerListing.findUnique({
        where: {
          tenantId_catalogProductId: {
            tenantId: tenant.id,
            catalogProductId: catalogProduct.id,
          },
        },
        include: { localProduct: true },
      });
      const localProduct =
        existing?.localProduct ??
        (await tx.product.create({
          data: {
            tenantId: tenant.id,
            sku: `RESELLER-${catalogProduct.sku}`,
            slug: `reseller-${catalogProduct.sku.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
            name: catalogProduct.name,
            description: catalogProduct.description,
            kind: catalogProduct.kind,
            fulfillmentMode: catalogProduct.fulfillmentMode,
            status: "ACTIVE",
            priceMinor: body.salePriceMinor,
            currency: catalogProduct.currency,
            stock: catalogProduct.stock ?? 100,
          },
        }));
      if (existing?.localProduct) {
        await tx.product.update({
          where: { id: localProduct.id },
          data: {
            priceMinor: body.salePriceMinor,
            status: "ACTIVE",
            stock: catalogProduct.stock ?? localProduct.stock,
          },
        });
      }
      return tx.resellerListing.upsert({
        where: {
          tenantId_catalogProductId: {
            tenantId: tenant.id,
            catalogProductId: catalogProduct.id,
          },
        },
        update: {
          localProductId: localProduct.id,
          salePriceMinor: body.salePriceMinor,
          commissionBps: body.commissionBps,
          active: true,
        },
        create: {
          tenantId: tenant.id,
          catalogProductId: catalogProduct.id,
          localProductId: localProduct.id,
          salePriceMinor: body.salePriceMinor,
          commissionBps: body.commissionBps,
          active: true,
        },
        include: { catalogProduct: true, localProduct: true },
      });
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "reseller.listing_saved", "ResellerListing", listing.id);
    return reply.code(201).send(listing);
  });


  app.post("/v1/reseller/listings/sync-stock", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "products.manage");
    const listings = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.resellerListing.findMany({
        where: { tenantId: tenant.id, active: true, localProductId: { not: null } },
        include: { catalogProduct: true, localProduct: true },
      }),
    );
    let synced = 0;
    await withTenantTransaction(prisma, tenant.id, async (tx) => {
      for (const listing of listings) {
        if (!listing.localProductId || listing.catalogProduct.stock === null) continue;
        const reserved = listing.localProduct?.reservedStock ?? 0;
        await tx.product.update({
          where: { id: listing.localProductId },
          data: {
            stock: Math.max(listing.catalogProduct.stock, reserved),
            priceMinor: listing.salePriceMinor,
            status: listing.catalogProduct.active ? "ACTIVE" : "ARCHIVED",
          },
        });
        synced += 1;
      }
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "reseller.stock_synced", "ResellerListing", tenant.id, { synced });
    return { ok: true, synced };
  });

  app.get("/v1/reseller/orders", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "orders.read");
    const orders = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.resellerOrder.findMany({
        where: { tenantId: tenant.id },
        orderBy: { createdAt: "desc" },
        take: 100,
        include: { order: { select: { orderNo: true, email: true, status: true } } },
      }),
    );
    return { items: orders };
  });

  app.get("/v1/reseller/settlement", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "finance.read");
    const result = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const summary = await settlementSummary(tx, tenant.id);
      const entries = await tx.settlementEntry.findMany({
        where: { tenantId: tenant.id },
        orderBy: { createdAt: "desc" },
        take: 100,
      });
      const withdrawals = await tx.withdrawalRequest.findMany({
        where: { tenantId: tenant.id },
        orderBy: { createdAt: "desc" },
        take: 50,
      });
      return { summary, entries, withdrawals };
    });
    return result;
  });

  app.post("/v1/reseller/withdrawals", async (req, reply) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "finance.read");
    const body = z
      .object({
        amountMinor: z.number().int().positive(),
        method: z.string().trim().min(1).max(80),
        accountName: z.string().trim().min(1).max(120),
        accountRef: z.string().trim().min(1).max(200),
      })
      .parse(req.body);
    const withdrawal = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const summary = await settlementSummary(tx, tenant.id);
      if (body.amountMinor > summary.availableMinor) {
        throw badRequest("提现金额超过可用结算余额");
      }
      const created = await tx.withdrawalRequest.create({
        data: { tenantId: tenant.id, ...body, currency: tenant.defaultCurrency },
      });
      await tx.settlementEntry.create({
        data: {
          tenantId: tenant.id,
          type: "WITHDRAWAL_HOLD",
          status: "AVAILABLE",
          amountMinor: -body.amountMinor,
          currency: tenant.defaultCurrency,
          balanceAfterMinor: summary.availableMinor - body.amountMinor,
          referenceType: "WITHDRAWAL",
          referenceId: created.id,
          description: "提现申请冻结可用余额",
        },
      });
      return created;
    });
    return reply.code(201).send(withdrawal);
  });

  app.patch("/v1/admin/withdrawals/:withdrawalId", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    requirePlatformPermission(auth, "platform.tenants.manage");
    const tenant = await resolveTenant(req, prisma, config);
    const params = z.object({ withdrawalId: z.string().min(1).max(128) }).parse(req.params);
    const body = z
      .object({
        status: z.enum(["APPROVED", "PAID", "REJECTED"]),
        rejectionReason: z.string().trim().max(500).optional(),
      })
      .parse(req.body);
    const withdrawal = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.withdrawalRequest.findFirst({
        where: { id: params.withdrawalId, tenantId: tenant.id },
      });
      if (!existing) throw notFound("提现申请不存在");
      if (existing.status === "PAID" || existing.status === "REJECTED") {
        throw badRequest("提现申请已结束，不能重复处理");
      }
      const updated = await tx.withdrawalRequest.update({
        where: { id: existing.id },
        data: {
          status: body.status,
          reviewedByUserId: auth.user.id,
          reviewedAt: new Date(),
          paidAt: body.status === "PAID" ? new Date() : existing.paidAt,
          rejectionReason: body.status === "REJECTED" ? body.rejectionReason : null,
        },
      });
      if (body.status === "REJECTED") {
        const summary = await settlementSummary(tx, tenant.id);
        await tx.settlementEntry.create({
          data: {
            tenantId: tenant.id,
            type: "WITHDRAWAL_REJECTED",
            status: "AVAILABLE",
            amountMinor: existing.amountMinor,
            currency: existing.currency,
            balanceAfterMinor: summary.availableMinor + existing.amountMinor,
            referenceType: "WITHDRAWAL",
            referenceId: existing.id,
            description: "提现拒绝，退回可用余额",
          },
        });
      }
      if (body.status === "PAID") {
        const summary = await settlementSummary(tx, tenant.id);
        await tx.settlementEntry.create({
          data: {
            tenantId: tenant.id,
            type: "WITHDRAWAL_PAID",
            status: "PAID",
            amountMinor: 0,
            currency: existing.currency,
            balanceAfterMinor: summary.availableMinor,
            referenceType: "WITHDRAWAL",
            referenceId: existing.id,
            description: "提现已打款",
          },
        });
      }
      return updated;
    });
    await writePlatformAudit(prisma, auth.user.id, "withdrawal.reviewed", "WithdrawalRequest", withdrawal.id, {
      status: withdrawal.status,
    });
    return withdrawal;
  });

  app.get("/v1/platform/central-fulfillment", async (req) => {
    const auth = await requireUser(req, prisma);
    requirePlatformPermission(auth, "platform.tenants.manage");
    const tenants = await prisma.tenant.findMany({ orderBy: { createdAt: "asc" } });
    const items = [];
    for (const tenant of tenants) {
      const orders = await withTenantTransaction(prisma, tenant.id, (tx) =>
        tx.resellerOrder.findMany({
          where: { tenantId: tenant.id, centralStatus: { in: ["QUEUED", "CENTRAL_STOCK_SHORTAGE", "SHIPPED"] } },
          orderBy: { createdAt: "asc" },
          take: 100,
          include: {
            order: { select: { orderNo: true, email: true, status: true, shippingAddress: true } },
            listing: { include: { catalogProduct: { select: { name: true, sku: true, stock: true } } } },
          },
        }),
      );
      items.push(...orders.map((order) => ({ ...order, tenant: { id: tenant.id, name: tenant.name, slug: tenant.slug } })));
    }
    return { items };
  });

  app.patch("/v1/platform/central-fulfillment/:resellerOrderId", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    requirePlatformPermission(auth, "platform.tenants.manage");
    const params = z.object({ resellerOrderId: z.string().min(1).max(128) }).parse(req.params);
    const body = z
      .object({
        tenantId: z.string().min(1).max(128),
        centralStatus: z.enum(["QUEUED", "SHIPPED", "FULFILLED", "CENTRAL_STOCK_SHORTAGE"]),
        carrier: z.string().trim().max(80).optional(),
        trackingNumber: z.string().trim().max(80).optional(),
      })
      .parse(req.body);
    const result = await withTenantTransaction(prisma, body.tenantId, async (tx) => {
      const existing = await tx.resellerOrder.findFirst({
        where: { id: params.resellerOrderId, tenantId: body.tenantId },
        include: { order: true },
      });
      if (!existing) throw notFound("中央履约订单不存在");
      const updated = await tx.resellerOrder.update({
        where: { id: existing.id },
        data: {
          centralStatus: body.centralStatus,
          status: body.centralStatus === "FULFILLED" ? "FULFILLED" : existing.status,
        },
      });
      if (body.centralStatus === "SHIPPED" || body.centralStatus === "FULFILLED") {
        await tx.shipment.upsert({
          where: { tenantId_orderId: { tenantId: body.tenantId, orderId: existing.orderId } },
          update: {
            carrier: body.carrier,
            trackingNumber: body.trackingNumber,
            status: body.centralStatus === "FULFILLED" ? "DELIVERED" : "SHIPPED",
            shippedAt: new Date(),
            deliveredAt: body.centralStatus === "FULFILLED" ? new Date() : null,
            detail: { centralOrderNo: existing.centralOrderNo, centralFulfillment: true },
          },
          create: {
            tenantId: body.tenantId,
            orderId: existing.orderId,
            carrier: body.carrier,
            trackingNumber: body.trackingNumber,
            status: body.centralStatus === "FULFILLED" ? "DELIVERED" : "SHIPPED",
            shippedAt: new Date(),
            deliveredAt: body.centralStatus === "FULFILLED" ? new Date() : null,
            detail: { centralOrderNo: existing.centralOrderNo, centralFulfillment: true },
          },
        });
        if (body.centralStatus === "FULFILLED" && existing.order.status !== "FULFILLED") {
          await tx.order.update({ where: { id: existing.orderId }, data: { status: "FULFILLED" } });
          await tx.orderEvent.create({
            data: {
              tenantId: body.tenantId,
              orderId: existing.orderId,
              fromStatus: existing.order.status,
              toStatus: "FULFILLED",
              actorType: "PLATFORM",
              actorId: auth.user.id,
              reason: "中央平台代履约完成",
            },
          });
        }
      }
      await tx.outboxEvent.create({
        data: {
          tenantId: body.tenantId,
          aggregateType: "ORDER",
          aggregateId: existing.orderId,
          eventType: "central.fulfillment_updated",
          payload: {
            orderId: existing.orderId,
            resellerOrderId: existing.id,
            centralStatus: body.centralStatus,
            carrier: body.carrier,
            trackingNumber: body.trackingNumber,
          },
        },
      });
      return updated;
    });
    await writePlatformAudit(
      prisma,
      auth.user.id,
      "central_fulfillment.updated",
      "ResellerOrder",
      result.id,
      { centralStatus: result.centralStatus, tenantId: body.tenantId },
    );
    return { item: result };
  });

  app.post("/v1/platform/central-fulfillment/:resellerOrderId/restock", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    requirePlatformPermission(auth, "platform.tenants.manage");
    const params = z.object({ resellerOrderId: z.string().min(1).max(128) }).parse(req.params);
    const body = z.object({ tenantId: z.string().min(1).max(128), quantity: z.number().int().min(1).max(100000) }).parse(req.body);
    const result = await withTenantTransaction(prisma, body.tenantId, async (tx) => {
      const existing = await tx.resellerOrder.findFirst({
        where: { id: params.resellerOrderId, tenantId: body.tenantId },
        include: { listing: { include: { catalogProduct: true } } },
      });
      if (!existing) throw notFound("中央履约订单不存在");
      const catalog = existing.listing.catalogProduct;
      if (catalog.stock !== null) {
        await tx.centralCatalogProduct.update({
          where: { id: catalog.id },
          data: { stock: catalog.stock + body.quantity },
        });
        const deducted = await tx.$executeRaw`
          UPDATE "CentralCatalogProduct"
          SET "stock" = "stock" - ${existing.quantity}, "updatedAt" = NOW()
          WHERE "id" = ${catalog.id} AND "stock" >= ${existing.quantity}
        `;
        if (deducted !== 1) throw badRequest("补货后中央库存仍不足");
      }
      return tx.resellerOrder.update({
        where: { id: existing.id },
        data: { centralStatus: "QUEUED", centralOrderNo: existing.centralOrderNo ?? `CENTRAL-${existing.id.slice(-10).toUpperCase()}` },
      });
    });
    await writePlatformAudit(prisma, auth.user.id, "central_fulfillment.restocked", "ResellerOrder", result.id, { quantity: body.quantity });
    return { item: result };
  });
}
