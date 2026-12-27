import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  assertCsrf,
  requireTenantPermission,
  requireUser,
  writeTenantAudit,
} from "../auth.js";
import type { ApiConfig } from "../config.js";
import { withTenantTransaction } from "../db.js";
import { badRequest, notFound } from "../errors.js";
import { resolveTenant } from "../tenant.js";

const settingsSchema = z.object({
  shippingEnabled: z.boolean(),
  defaultShippingMinor: z.number().int().nonnegative(),
  freeShippingThresholdMinor: z.number().int().nonnegative().nullable(),
  shippingPerKgMinor: z.number().int().nonnegative(),
  remoteProvinces: z.array(z.string().trim().min(1).max(80)).max(50),
  remoteSurchargeMinor: z.number().int().nonnegative(),
  taxEnabled: z.boolean(),
  taxRateBps: z.number().int().min(0).max(10000),
  pricesIncludeTax: z.boolean(),
  taxOnShipping: z.boolean(),
  invoiceEnabled: z.boolean(),
});

const shippingRuleSchema = z.object({
  name: z.string().trim().min(1).max(120),
  country: z.string().trim().toUpperCase().length(2).optional(),
  province: z.string().trim().min(1).max(80).optional(),
  baseMinor: z.number().int().nonnegative(),
  freeThresholdMinor: z.number().int().nonnegative().nullable().optional(),
  perKgMinor: z.number().int().nonnegative().default(0),
  priority: z.number().int().default(0),
  active: z.boolean().default(true),
});

export function registerCommerceRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  config: ApiConfig,
): void {
  app.get("/v1/admin/commerce-settings", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const [settings, shippingRules, invoices] = await withTenantTransaction(
      prisma,
      tenant.id,
      async (tx) => {
        const [settings, shippingRules, invoices] = await Promise.all([
          tx.tenantCommerceSettings.findUnique({ where: { tenantId: tenant.id } }),
          tx.shippingRule.findMany({
            where: { tenantId: tenant.id },
            orderBy: [{ priority: "desc" }, { createdAt: "desc" }],
          }),
          tx.invoiceRequest.findMany({
            where: { tenantId: tenant.id },
            orderBy: { createdAt: "desc" },
            take: 100,
            include: { order: { select: { orderNo: true, status: true } } },
          }),
        ]);
        return [settings, shippingRules, invoices] as const;
      },
    );
    return { settings, shippingRules, invoices };
  });

  app.put("/v1/admin/commerce-settings", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const body = settingsSchema.parse(req.body);
    const settings = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.tenantCommerceSettings.upsert({
        where: { tenantId: tenant.id },
        create: { tenantId: tenant.id, ...body },
        update: body,
      }),
    );
    await writeTenantAudit(
      prisma,
      tenant.id,
      auth.user.id,
      "commerce_settings.updated",
      "TenantCommerceSettings",
      settings.id,
    );
    return { settings };
  });

  app.post("/v1/admin/shipping-rules", async (req, reply) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const body = shippingRuleSchema.parse(req.body);
    const rule = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.shippingRule.create({ data: { tenantId: tenant.id, ...body } }),
    );
    return reply.code(201).send({ rule });
  });

  app.delete("/v1/admin/shipping-rules/:ruleId", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const params = z.object({ ruleId: z.string().min(1).max(128) }).parse(req.params);
    const result = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.shippingRule.deleteMany({ where: { id: params.ruleId, tenantId: tenant.id } }),
    );
    if (result.count === 0) throw notFound("运费规则不存在");
    return { ok: true };
  });

  app.post("/v1/orders/:orderNo/invoice-request", async (req, reply) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const params = z.object({ orderNo: z.string().min(1).max(80) }).parse(req.params);
    const body = z
      .object({
        type: z.enum(["PERSONAL", "COMPANY"]),
        title: z.string().trim().min(1).max(200),
        taxId: z.string().trim().min(5).max(40).optional(),
        email: z.string().trim().toLowerCase().email().max(254).optional(),
      })
      .parse(req.body);
    if (body.type === "COMPANY" && !body.taxId) {
      throw badRequest("企业发票必须填写纳税人识别号");
    }
    const invoice = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const settings = await tx.tenantCommerceSettings.findUnique({
        where: { tenantId: tenant.id },
      });
      if (settings && !settings.invoiceEnabled) throw badRequest("该店铺暂未开启发票申请");
      const order = await tx.order.findFirst({
        where: { tenantId: tenant.id, orderNo: params.orderNo, userId: auth.user.id },
      });
      if (!order) throw notFound("订单不存在");
      return tx.invoiceRequest.upsert({
        where: { orderId: order.id },
        create: {
          tenantId: tenant.id,
          orderId: order.id,
          type: body.type,
          title: body.title,
          taxId: body.taxId,
          email: body.email ?? auth.user.email,
          amountMinor: order.totalMinor,
          currency: order.currency,
        },
        update: {
          type: body.type,
          title: body.title,
          taxId: body.taxId,
          email: body.email ?? auth.user.email,
          status: "PENDING",
        },
      });
    });
    return reply.code(201).send({ invoice });
  });

  app.patch("/v1/admin/invoices/:invoiceId", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const params = z.object({ invoiceId: z.string().min(1).max(128) }).parse(req.params);
    const body = z
      .object({
        status: z.enum(["PENDING", "APPROVED", "ISSUED", "REJECTED", "VOIDED"]),
        invoiceNo: z.string().trim().min(1).max(80).optional(),
        fileUrl: z.string().url().max(2000).optional(),
        note: z.string().trim().max(500).optional(),
      })
      .parse(req.body);
    if (body.status === "ISSUED" && !body.invoiceNo) {
      throw badRequest("开具发票必须填写发票号码");
    }
    const invoice = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.invoiceRequest.findFirst({
        where: { id: params.invoiceId, tenantId: tenant.id },
      });
      if (!existing) throw notFound("发票申请不存在");
      return tx.invoiceRequest.update({
        where: { id: existing.id },
        data: {
          status: body.status,
          invoiceNo: body.invoiceNo ?? existing.invoiceNo,
          fileUrl: body.fileUrl ?? existing.fileUrl,
          note: body.note ?? existing.note,
          issuedAt: body.status === "ISSUED" ? new Date() : existing.issuedAt,
        },
      });
    });
    await writeTenantAudit(
      prisma,
      tenant.id,
      auth.user.id,
      "invoice.updated",
      "InvoiceRequest",
      invoice.id,
      { status: invoice.status },
    );
    return { invoice };
  });
}
