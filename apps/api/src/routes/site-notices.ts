import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  assertCsrf,
  requirePlatformPermission,
  requireUser,
  writePlatformAudit,
  writeTenantAudit,
} from "../auth.js";
import type { ApiConfig } from "../config.js";
import { withTenantTransaction } from "../db.js";
import { AppError, notFound } from "../errors.js";
import { resolveHostShopContext, resolveTenant } from "../tenant.js";

/**
 * 站点提示三件套，全部按归属隔离、互不串显：
 * 1. 页脚提示：主站/分站用各自 TenantBrand，商家用 Merchant 自有字段。
 * 2. 注册违规弹窗：总部配置文案，商家入驻/分站申请提交前弹窗确认。
 * 3. 跑马灯：复用 Advertisement（placement=跑马灯）；店铺自有 merchantId
 *    为空，商家自有带 merchantId。前台按 Host 归属取数，总部的跑马灯
 *    不进商家/分站，商家/分站各自后台配置自己的。
 */

export const MARQUEE_PLACEMENT = "跑马灯";

const DEFAULT_NOTICE = {
  enabled: true,
  title: "经营规范提示",
  body: "禁止发布或销售违规商品、从事欺诈引流等违规经营行为。一经发现，平台有权冻结店铺、封停账号并追究责任。",
};

const optionalText = (max: number) =>
  z.string().trim().max(max).nullable().optional();

const marqueeFields = {
  title: z.string().trim().min(1).max(200),
  linkUrl: z.string().trim().url().max(2000).nullable().optional(),
  startsAt: z.string().datetime().nullable().optional(),
  endsAt: z.string().datetime().nullable().optional(),
  active: z.boolean().default(true),
  sortOrder: z.number().int().min(-100000).max(100000).default(0),
};

function marqueeData(body: z.infer<z.ZodObject<typeof marqueeFields>>) {
  return {
    title: body.title,
    linkUrl: body.linkUrl ?? null,
    startsAt: body.startsAt ? new Date(body.startsAt) : null,
    endsAt: body.endsAt ? new Date(body.endsAt) : null,
    active: body.active,
    sortOrder: body.sortOrder,
  };
}

export function registerSiteNoticeRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  config: ApiConfig,
): void {
  async function requireMerchant(req: any) {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    const merchant = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.merchant.findFirst({ where: { tenantId: tenant.id, userId: auth.user.id } }),
    );
    if (!merchant) throw notFound("你尚未在本店入驻为商家");
    return { auth, tenant, merchant };
  }

  function assertMerchantActive(merchant: any): void {
    if (merchant.status === "FROZEN") {
      throw new AppError(403, "MERCHANT_FROZEN", "商家已被冻结，工作台只读；请联系店铺管理员");
    }
  }

  // 前台跑马灯：按 Host 归属取数。商家域名只取该商家自有；主站/分站
  // 只取本租户自有（merchantId 为空），总部内容不下发到商家/分站。
  app.get("/v1/store/marquee", async (req) => {
    const host = await resolveHostShopContext(req, prisma);
    if (!host.tenant) return { items: [] };
    const now = new Date();
    const items = await withTenantTransaction(prisma, host.tenant.id, (tx) =>
      tx.advertisement.findMany({
        where: {
          tenantId: host.tenant!.id,
          merchantId: host.merchant ? host.merchant.id : null,
          placement: MARQUEE_PLACEMENT,
          active: true,
          AND: [
            { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
            { OR: [{ endsAt: null }, { endsAt: { gte: now } }] },
          ],
        },
        orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
        take: 20,
        select: { id: true, title: true, linkUrl: true },
      }),
    );
    return { items };
  });

  // 前台图片广告位：后台「内容与广告」直传图片、选位置（首页/客户中心）
  // 后在此下发。归属隔离与跑马灯一致：商家域名只取商家自有，主站/分站
  // 只取本租户自有。只下发带图片的广告，纯文字广告不占图片位。
  app.get("/v1/store/ads", async (req) => {
    const query = z.object({ placement: z.enum(["首页", "客户中心"]).default("首页") }).parse(req.query ?? {});
    const host = await resolveHostShopContext(req, prisma);
    if (!host.tenant) return { items: [] };
    const now = new Date();
    const items = await withTenantTransaction(prisma, host.tenant.id, (tx) =>
      tx.advertisement.findMany({
        where: {
          tenantId: host.tenant!.id,
          merchantId: host.merchant ? host.merchant.id : null,
          placement: query.placement,
          active: true,
          imageUrl: { not: null },
          AND: [
            { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
            { OR: [{ endsAt: null }, { endsAt: { gte: now } }] },
          ],
        },
        orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
        take: 8,
        select: { id: true, title: true, imageUrl: true, linkUrl: true },
      }),
    );
    return { items };
  });

  // 注册违规弹窗文案（公开读，注册流程提交前弹窗确认）。
  app.get("/v1/registration-notice", async () => {
    const row = await prisma.registrationNoticeConfig
      .findUnique({ where: { id: 1 } })
      .catch(() => null);
    return row
      ? { enabled: row.enabled, title: row.title, body: row.body }
      : DEFAULT_NOTICE;
  });

  app.get("/v1/platform/registration-notice", async (req) => {
    const auth = await requireUser(req, prisma);
    requirePlatformPermission(auth, "platform.tenants.read");
    const row = await prisma.registrationNoticeConfig
      .findUnique({ where: { id: 1 } })
      .catch(() => null);
    return row ?? { id: 1, ...DEFAULT_NOTICE };
  });

  app.put("/v1/platform/registration-notice", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    requirePlatformPermission(auth, "platform.tenants.manage");
    const body = z
      .object({
        enabled: z.boolean(),
        title: z.string().trim().min(1).max(80),
        body: z.string().trim().min(1).max(1000),
      })
      .strict()
      .parse(req.body);
    const row = await prisma.registrationNoticeConfig.upsert({
      where: { id: 1 },
      update: { ...body, updatedByUserId: auth.user.id },
      create: { id: 1, ...body, updatedByUserId: auth.user.id },
    });
    await writePlatformAudit(prisma, auth.user.id, "registration_notice.updated", "RegistrationNoticeConfig", "1", {
      enabled: row.enabled,
    });
    return row;
  });

  // 商家页脚提示：商家自有字段，只影响商家域名页脚。
  app.get("/v1/merchant/footer", async (req) => {
    const { merchant } = await requireMerchant(req);
    return {
      footerTitle: merchant.footerTitle ?? null,
      footerText: merchant.footerText ?? null,
      footerNotice: merchant.footerNotice ?? null,
    };
  });

  app.patch("/v1/merchant/footer", async (req) => {
    const { auth, tenant, merchant } = await requireMerchant(req);
    assertCsrf(req, auth);
    assertMerchantActive(merchant);
    const body = z
      .object({
        footerTitle: optionalText(120),
        footerText: optionalText(500),
        footerNotice: optionalText(500),
      })
      .strict()
      .refine((v) => Object.keys(v).length > 0, "至少提供一个要更新的字段")
      .parse(req.body);
    const updated = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.merchant.update({
        where: { id: merchant.id },
        data: {
          ...(body.footerTitle !== undefined ? { footerTitle: body.footerTitle || null } : {}),
          ...(body.footerText !== undefined ? { footerText: body.footerText || null } : {}),
          ...(body.footerNotice !== undefined ? { footerNotice: body.footerNotice || null } : {}),
        },
      }),
    );
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "merchant.footer_updated", "Merchant", merchant.id);
    return {
      footerTitle: updated.footerTitle ?? null,
      footerText: updated.footerText ?? null,
      footerNotice: updated.footerNotice ?? null,
    };
  });

  // 商家跑马灯 CRUD：只管自己 merchantId 名下的条目。
  app.get("/v1/merchant/marquee", async (req) => {
    const { tenant, merchant } = await requireMerchant(req);
    const items = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.advertisement.findMany({
        where: { tenantId: tenant.id, merchantId: merchant.id, placement: MARQUEE_PLACEMENT },
        orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
        take: 50,
      }),
    );
    return { items };
  });

  app.post("/v1/merchant/marquee", async (req, reply) => {
    const { auth, tenant, merchant } = await requireMerchant(req);
    assertCsrf(req, auth);
    assertMerchantActive(merchant);
    const body = z.object(marqueeFields).strict().parse(req.body);
    const item = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.advertisement.create({
        data: {
          tenantId: tenant.id,
          merchantId: merchant.id,
          placement: MARQUEE_PLACEMENT,
          ...marqueeData(body),
        },
      }),
    );
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "merchant.marquee_created", "Advertisement", item.id);
    return reply.code(201).send(item);
  });

  app.patch("/v1/merchant/marquee/:id", async (req) => {
    const { auth, tenant, merchant } = await requireMerchant(req);
    assertCsrf(req, auth);
    assertMerchantActive(merchant);
    const { id } = z.object({ id: z.string().min(1).max(128) }).parse(req.params);
    const body = z
      .object({ ...marqueeFields, title: marqueeFields.title.optional(), active: z.boolean().optional(), sortOrder: marqueeFields.sortOrder.optional() })
      .strict()
      .refine((v) => Object.keys(v).length > 0, "至少提供一个要更新的字段")
      .parse(req.body);
    const item = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.advertisement.findFirst({
        where: { id, tenantId: tenant.id, merchantId: merchant.id, placement: MARQUEE_PLACEMENT },
      });
      if (!existing) throw notFound("跑马灯条目不存在");
      return tx.advertisement.update({
        where: { id },
        data: {
          ...(body.title !== undefined ? { title: body.title } : {}),
          ...(body.linkUrl !== undefined ? { linkUrl: body.linkUrl ?? null } : {}),
          ...(body.startsAt !== undefined ? { startsAt: body.startsAt ? new Date(body.startsAt) : null } : {}),
          ...(body.endsAt !== undefined ? { endsAt: body.endsAt ? new Date(body.endsAt) : null } : {}),
          ...(body.active !== undefined ? { active: body.active } : {}),
          ...(body.sortOrder !== undefined ? { sortOrder: body.sortOrder } : {}),
        },
      });
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "merchant.marquee_updated", "Advertisement", item.id);
    return item;
  });

  app.delete("/v1/merchant/marquee/:id", async (req) => {
    const { auth, tenant, merchant } = await requireMerchant(req);
    assertCsrf(req, auth);
    assertMerchantActive(merchant);
    const { id } = z.object({ id: z.string().min(1).max(128) }).parse(req.params);
    await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.advertisement.findFirst({
        where: { id, tenantId: tenant.id, merchantId: merchant.id, placement: MARQUEE_PLACEMENT },
      });
      if (!existing) throw notFound("跑马灯条目不存在");
      await tx.advertisement.delete({ where: { id } });
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "merchant.marquee_deleted", "Advertisement", id);
    return { ok: true };
  });
}
