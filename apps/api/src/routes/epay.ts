import { createHash } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  assertCsrf,
  ensureTenantCustomer,
  hashToken,
  requirePlatformPermission,
  requireUser,
  type AuthContext,
} from "../auth.js";
import type { ApiConfig } from "../config.js";
import { withPlatformTransaction, withTenantTransaction } from "../db.js";
import {
  assertEpayUrl,
  buildEpayReturnUrl,
  channelModeLabel,
  confirmEpayOrderPaid,
  createEpayOrder,
  decryptEpayChannelConfig,
  decryptEpayMerchantKey,
  encryptEpayChannelConfig,
  encryptEpayMerchantKey,
  epayTypeName,
  formatMoney,
  generateEpayMerchantKey,
  generateEpaySettleNo,
  maskSettleAccount,
  notifyEpayMerchant,
  parseEpayType,
  parseMoneyToMinor,
  publicChannelPaymentInfo,
  serializeEpayCallbackLog,
  serializeEpayChannel,
  serializeEpayMerchant,
  serializeEpayOrder,
  serializeEpaySettle,
  serializeEpayTransfer,
  syncMallOrderPaid,
  verifyEpaySign,
  EPAY_SETTLE_ACCOUNT_CONTEXT,
  type EpayDeps,
} from "../epay-service.js";
import { AppError, badRequest, conflict, notFound } from "../errors.js";
import { expireOrderIfNeeded } from "../order-service.js";
import type { OutboundHttpClient } from "../outbound-http.js";
import { encryptSecret } from "../secret.js";
import { resolveTenant } from "../tenant.js";

/**
 * 易支付路由三组：
 * 1. 总部管理 /v1/platform/epay/*：商户/通道 CRUD、订单查询与人工
 *    确认/关闭/重发通知/重试商城同步、结算创建与审核、回调日志、
 *    统计。仅平台权限（读 platform.tenants.read、写 .manage），
 *    数据经 llx_platform client，商户 key/通道配置永不回显明文
 *    （商户 key 仅创建/重置时一次性返回）。
 * 2. 对外兼容 /epay/submit.php、/epay/mapi.php、/epay/api.php
 *    （act=order 查单）与 /v1/epay/* 同义路径：经典 MD5 签名验签。
 *    通道无上游凭据时为码支付/手动确认兜底，付款页与响应明确标注
 *    人工确认，不虚构官方协议；通道回调 /epay/notify/:channelId
 *    只接受本系统 MD5 签名约定（通道配置 notifyKey）。
 * 3. 商城对接 POST /v1/orders/:orderNo/epay-payments：商城订单经
 *    内置商户创建易支付单，支付成功回写商城订单已支付。
 */

const idParam = z.object({ id: z.string().min(1).max(128) });
const pagination = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

const merchantFields = {
  name: z.string().trim().min(1).max(120),
  pid: z.number().int().positive().max(2_147_483_647).optional(),
  key: z.string().trim().min(16).max(128).optional(),
  status: z.enum(["ACTIVE", "DISABLED"]).optional(),
  isMallInternal: z.boolean().optional(),
  feeBpsOverride: z.number().int().min(0).max(10_000).nullable().optional(),
  groupId: z.string().min(1).max(128).nullable().optional(),
  contactName: z.string().trim().max(80).nullable().optional(),
  contactEmail: z.string().trim().email().max(254).nullable().optional(),
  settleAccount: z.string().trim().min(1).max(500).nullable().optional(),
  remark: z.string().trim().max(500).nullable().optional(),
};

const channelFields = {
  code: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9_-]{1,62}$/),
  name: z.string().trim().min(1).max(120),
  type: z.enum(["ALIPAY", "WXPAY", "QQPAY", "BANK"]),
  mode: z.enum(["QR_MANUAL", "MANUAL_CONFIRM", "UPSTREAM"]).optional(),
  enabled: z.boolean().optional(),
  weight: z.number().int().min(0).max(1000).optional(),
  feeBps: z.number().int().min(0).max(10_000).optional(),
  minAmountMinor: z.number().int().min(0).nullable().optional(),
  maxAmountMinor: z.number().int().min(0).nullable().optional(),
  dailyLimitMinor: z.number().int().min(0).nullable().optional(),
  qrCodeUrl: z.string().trim().max(2000).nullable().optional(),
  accountName: z.string().trim().max(120).nullable().optional(),
  instructions: z.string().trim().max(1000).nullable().optional(),
  // 敏感配置（上游凭据、notifyKey 等）：只写不读，加密存储；
  // 传 null 清空，传对象整体替换。
  config: z.record(z.string(), z.unknown()).nullable().optional(),
  sort: z.number().int().min(-1000).max(1000).optional(),
  remark: z.string().trim().max(500).nullable().optional(),
};

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** 合并 query 与 body 参数为字符串表（经典接口 GET/POST 均可）。 */
function stringParams(req: FastifyRequest): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const source of [req.query, req.body]) {
    if (!source || typeof source !== "object" || Array.isArray(source)) continue;
    for (const [name, value] of Object.entries(source as Record<string, unknown>)) {
      if (typeof value === "string") merged[name] = value;
      else if (typeof value === "number" || typeof value === "boolean") {
        merged[name] = String(value);
      } else if (Array.isArray(value) && typeof value[0] === "string") {
        merged[name] = value[0];
      }
    }
  }
  return merged;
}

export function registerEpayRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  platformPrisma: PrismaClient,
  config: ApiConfig,
  options: { outbound?: OutboundHttpClient; random?: () => number } = {},
): void {
  const deps: EpayDeps = {
    prisma,
    platformPrisma,
    config,
    outbound: options.outbound,
    random: options.random,
  };

  async function requirePlatform(req: FastifyRequest, write: boolean): Promise<AuthContext> {
    const auth = await requireUser(req, prisma);
    if (write) assertCsrf(req, auth);
    requirePlatformPermission(
      auth,
      write ? "platform.tenants.manage" : "platform.tenants.read",
    );
    return auth;
  }

  async function audit(
    tx: Parameters<Parameters<typeof withPlatformTransaction>[1]>[0],
    actorId: string,
    action: string,
    targetType: string,
    targetId: string,
    detail?: Record<string, unknown>,
  ): Promise<void> {
    await tx.platformAuditLog.create({
      data: {
        actorType: "USER",
        actorId,
        action,
        targetType,
        targetId,
        detail: detail as never,
      },
    });
  }

  // ---------- 总部管理：统计 ----------
  app.get("/v1/platform/epay/stats", async (req) => {
    await requirePlatform(req, false);
    return withPlatformTransaction(platformPrisma, async (tx) => {
      const start = new Date();
      start.setHours(0, 0, 0, 0);
      const [paid, todayPaid, pending, merchants, channels, settlePending, byType, byStatus] =
        await Promise.all([
          tx.epayOrder.aggregate({
            where: { status: "PAID" },
            _sum: { moneyMinor: true, feeMinor: true, netMinor: true },
            _count: { _all: true },
          }),
          tx.epayOrder.aggregate({
            where: { status: "PAID", paidAt: { gte: start } },
            _sum: { moneyMinor: true, feeMinor: true, netMinor: true },
            _count: { _all: true },
          }),
          tx.epayOrder.count({ where: { status: "PENDING" } }),
          tx.epayMerchant.aggregate({
            _sum: { balanceMinor: true, frozenMinor: true },
            _count: { _all: true },
          }),
          tx.epayChannel.count({ where: { enabled: true } }),
          tx.epaySettle.aggregate({
            where: { status: { in: ["PENDING", "APPROVED"] } },
            _sum: { amountMinor: true },
            _count: { _all: true },
          }),
          tx.epayOrder.groupBy({
            by: ["type"],
            where: { status: "PAID" },
            _sum: { moneyMinor: true, feeMinor: true },
            _count: { _all: true },
          }),
          tx.epayOrder.groupBy({ by: ["status"], _count: { _all: true } }),
        ]);
      const sum = (value: typeof paid) => ({
        count: value._count._all,
        moneyMinor: value._sum.moneyMinor ?? 0,
        feeMinor: value._sum.feeMinor ?? 0,
        netMinor: value._sum.netMinor ?? 0,
      });
      return {
        paid: sum(paid),
        todayPaid: sum(todayPaid),
        pendingOrders: pending,
        merchants: {
          count: merchants._count._all,
          balanceMinor: merchants._sum.balanceMinor ?? 0,
          frozenMinor: merchants._sum.frozenMinor ?? 0,
        },
        enabledChannels: channels,
        settlePending: {
          count: settlePending._count._all,
          amountMinor: settlePending._sum.amountMinor ?? 0,
        },
        byType: byType.map((row) => ({
          type: epayTypeName(row.type),
          count: row._count._all,
          moneyMinor: row._sum.moneyMinor ?? 0,
          feeMinor: row._sum.feeMinor ?? 0,
        })),
        byStatus: byStatus.map((row) => ({ status: row.status, count: row._count._all })),
      };
    });
  });

  // ---------- 总部管理：商户 ----------
  app.get("/v1/platform/epay/merchants", async (req) => {
    await requirePlatform(req, false);
    const query = pagination
      .extend({
        q: z.string().trim().max(120).optional(),
        status: z.enum(["ACTIVE", "DISABLED"]).optional(),
      })
      .parse(req.query);
    return withPlatformTransaction(platformPrisma, async (tx) => {
      const where = {
        ...(query.status ? { status: query.status } : {}),
        ...(query.q
          ? {
              OR: [
                { name: { contains: query.q } },
                ...(Number.isInteger(Number(query.q)) ? [{ pid: Number(query.q) }] : []),
              ],
            }
          : {}),
      };
      const [total, items] = await Promise.all([
        tx.epayMerchant.count({ where }),
        tx.epayMerchant.findMany({
          where,
          orderBy: { createdAt: "asc" },
          skip: (query.page - 1) * query.pageSize,
          take: query.pageSize,
        }),
      ]);
      return { items: items.map(serializeEpayMerchant), total, page: query.page, pageSize: query.pageSize };
    });
  });

  app.post("/v1/platform/epay/merchants", async (req, reply) => {
    const auth = await requirePlatform(req, true);
    const body = z.object(merchantFields).strict().parse(req.body);
    const key = body.key ?? generateEpayMerchantKey();
    const created = await withPlatformTransaction(platformPrisma, async (tx) => {
      if (body.isMallInternal) {
        const existing = await tx.epayMerchant.findFirst({ where: { isMallInternal: true } });
        if (existing) throw conflict("商城内置商户已存在，全站只能设置一个");
      }
      let pid = body.pid;
      if (!pid) {
        const last = await tx.epayMerchant.findFirst({ orderBy: { pid: "desc" }, select: { pid: true } });
        pid = Math.max(1000, (last?.pid ?? 999) + 1);
      }
      const merchant = await tx.epayMerchant.create({
        data: {
          pid,
          name: body.name,
          encryptedKey: encryptEpayMerchantKey(key, config),
          status: body.status ?? "ACTIVE",
          isMallInternal: body.isMallInternal ?? false,
          feeBpsOverride: body.feeBpsOverride ?? null,
          groupId: body.groupId ?? null,
          contactName: body.contactName ?? null,
          contactEmail: body.contactEmail ?? null,
          encryptedSettleAccount: body.settleAccount
            ? encryptSecret(body.settleAccount, config.dataEncryptionKeyring, EPAY_SETTLE_ACCOUNT_CONTEXT)
            : null,
          settleAccountMasked: body.settleAccount ? maskSettleAccount(body.settleAccount) : null,
          remark: body.remark ?? null,
          createdByUserId: auth.user.id,
          updatedByUserId: auth.user.id,
        },
      });
      await audit(tx, auth.user.id, "epay.merchant.created", "EpayMerchant", merchant.id, {
        pid: merchant.pid,
        isMallInternal: merchant.isMallInternal,
      });
      return merchant;
    });
    // key 明文仅本次响应返回，之后任何接口不回显。
    return reply.code(201).send({ item: serializeEpayMerchant(created), key });
  });

  app.get("/v1/platform/epay/merchants/:id", async (req) => {
    await requirePlatform(req, false);
    const { id } = idParam.parse(req.params);
    const merchant = await withPlatformTransaction(platformPrisma, (tx) =>
      tx.epayMerchant.findUnique({ where: { id } }),
    );
    if (!merchant) throw notFound("易支付商户不存在");
    return { item: serializeEpayMerchant(merchant) };
  });

  app.patch("/v1/platform/epay/merchants/:id", async (req) => {
    const auth = await requirePlatform(req, true);
    const { id } = idParam.parse(req.params);
    const body = z
      .object({ ...merchantFields, name: merchantFields.name.optional() })
      .omit({ pid: true, key: true })
      .strict()
      .refine((value) => Object.keys(value).length > 0, "至少提供一项配置")
      .parse(req.body);
    const updated = await withPlatformTransaction(platformPrisma, async (tx) => {
      const existing = await tx.epayMerchant.findUnique({ where: { id } });
      if (!existing) throw notFound("易支付商户不存在");
      if (body.isMallInternal && !existing.isMallInternal) {
        const other = await tx.epayMerchant.findFirst({
          where: { isMallInternal: true, id: { not: id } },
        });
        if (other) throw conflict("商城内置商户已存在，全站只能设置一个");
      }
      const merchant = await tx.epayMerchant.update({
        where: { id },
        data: {
          name: body.name,
          status: body.status,
          isMallInternal: body.isMallInternal,
          feeBpsOverride: body.feeBpsOverride,
          groupId: body.groupId,
          contactName: body.contactName,
          contactEmail: body.contactEmail,
          ...(body.settleAccount !== undefined
            ? {
                encryptedSettleAccount: body.settleAccount
                  ? encryptSecret(body.settleAccount, config.dataEncryptionKeyring, EPAY_SETTLE_ACCOUNT_CONTEXT)
                  : null,
                settleAccountMasked: body.settleAccount
                  ? maskSettleAccount(body.settleAccount)
                  : null,
              }
            : {}),
          remark: body.remark,
          updatedByUserId: auth.user.id,
        },
      });
      await audit(tx, auth.user.id, "epay.merchant.updated", "EpayMerchant", id, {
        fields: Object.keys(body),
      });
      return merchant;
    });
    return { item: serializeEpayMerchant(updated) };
  });

  app.post("/v1/platform/epay/merchants/:id/reset-key", async (req) => {
    const auth = await requirePlatform(req, true);
    const { id } = idParam.parse(req.params);
    const body = z
      .object({ key: z.string().trim().min(16).max(128).optional() })
      .strict()
      .parse(req.body ?? {});
    const key = body.key ?? generateEpayMerchantKey();
    const updated = await withPlatformTransaction(platformPrisma, async (tx) => {
      const existing = await tx.epayMerchant.findUnique({ where: { id } });
      if (!existing) throw notFound("易支付商户不存在");
      const merchant = await tx.epayMerchant.update({
        where: { id },
        data: {
          encryptedKey: encryptEpayMerchantKey(key, config),
          keyVersion: { increment: 1 },
          keyRotatedAt: new Date(),
          updatedByUserId: auth.user.id,
        },
      });
      await audit(tx, auth.user.id, "epay.merchant.key_reset", "EpayMerchant", id, {
        pid: merchant.pid,
        keyVersion: merchant.keyVersion,
      });
      return merchant;
    });
    return { item: serializeEpayMerchant(updated), key };
  });

  // ---------- 总部管理：通道 ----------
  app.get("/v1/platform/epay/channels", async (req) => {
    await requirePlatform(req, false);
    const query = z
      .object({
        type: z.enum(["ALIPAY", "WXPAY", "QQPAY", "BANK"]).optional(),
        enabled: z.enum(["true", "false"]).optional(),
      })
      .parse(req.query);
    const items = await withPlatformTransaction(platformPrisma, (tx) =>
      tx.epayChannel.findMany({
        where: {
          ...(query.type ? { type: query.type } : {}),
          ...(query.enabled ? { enabled: query.enabled === "true" } : {}),
        },
        orderBy: [{ sort: "asc" }, { createdAt: "asc" }],
        take: 500,
      }),
    );
    return { items: items.map(serializeEpayChannel), total: items.length };
  });

  function channelData(body: z.infer<z.ZodObject<typeof channelFields>>, partial: boolean) {
    if (
      body.minAmountMinor != null &&
      body.maxAmountMinor != null &&
      body.minAmountMinor > body.maxAmountMinor
    ) {
      throw badRequest("通道最小金额不能大于最大金额");
    }
    if (body.qrCodeUrl) assertEpayUrl(body.qrCodeUrl, "qrCodeUrl");
    return {
      ...(partial ? {} : { code: body.code, type: body.type }),
      name: body.name,
      mode: body.mode,
      enabled: body.enabled,
      weight: body.weight,
      feeBps: body.feeBps,
      minAmountMinor: body.minAmountMinor,
      maxAmountMinor: body.maxAmountMinor,
      dailyLimitMinor: body.dailyLimitMinor,
      qrCodeUrl: body.qrCodeUrl,
      accountName: body.accountName,
      instructions: body.instructions,
      ...(body.config !== undefined
        ? body.config === null
          ? { encryptedConfig: null, configKeys: null }
          : {
              encryptedConfig: encryptEpayChannelConfig(body.config, config),
              configKeys: Object.keys(body.config),
            }
        : {}),
      sort: body.sort,
      remark: body.remark,
    };
  }

  app.post("/v1/platform/epay/channels", async (req, reply) => {
    const auth = await requirePlatform(req, true);
    const body = z.object(channelFields).strict().parse(req.body);
    const created = await withPlatformTransaction(platformPrisma, async (tx) => {
      const channel = await tx.epayChannel.create({
        data: {
          ...channelData(body, false),
          code: body.code,
          type: body.type,
          name: body.name,
          createdByUserId: auth.user.id,
          updatedByUserId: auth.user.id,
        } as never,
      });
      await audit(tx, auth.user.id, "epay.channel.created", "EpayChannel", channel.id, {
        code: channel.code,
        type: channel.type,
        mode: channel.mode,
      });
      return channel;
    });
    return reply.code(201).send({ item: serializeEpayChannel(created) });
  });

  app.patch("/v1/platform/epay/channels/:id", async (req) => {
    const auth = await requirePlatform(req, true);
    const { id } = idParam.parse(req.params);
    const body = z
      .object({ ...channelFields, code: channelFields.code.optional(), name: channelFields.name.optional(), type: channelFields.type.optional() })
      .strict()
      .refine((value) => Object.keys(value).length > 0, "至少提供一项配置")
      .parse(req.body);
    const updated = await withPlatformTransaction(platformPrisma, async (tx) => {
      const existing = await tx.epayChannel.findUnique({ where: { id } });
      if (!existing) throw notFound("易支付通道不存在");
      const channel = await tx.epayChannel.update({
        where: { id },
        data: {
          ...channelData(body as never, true),
          code: body.code,
          type: body.type,
          updatedByUserId: auth.user.id,
        } as never,
      });
      await audit(tx, auth.user.id, "epay.channel.updated", "EpayChannel", id, {
        fields: Object.keys(body),
      });
      return channel;
    });
    return { item: serializeEpayChannel(updated) };
  });

  // ---------- 总部管理：订单 ----------
  app.get("/v1/platform/epay/orders", async (req) => {
    await requirePlatform(req, false);
    const query = pagination
      .extend({
        status: z.enum(["PENDING", "PAID", "CLOSED", "FAILED"]).optional(),
        type: z.enum(["ALIPAY", "WXPAY", "QQPAY", "BANK"]).optional(),
        source: z.enum(["EXTERNAL", "MALL"]).optional(),
        pid: z.coerce.number().int().positive().optional(),
        q: z.string().trim().max(120).optional(),
      })
      .parse(req.query);
    return withPlatformTransaction(platformPrisma, async (tx) => {
      const where = {
        ...(query.status ? { status: query.status } : {}),
        ...(query.type ? { type: query.type } : {}),
        ...(query.source ? { source: query.source } : {}),
        ...(query.pid ? { pid: query.pid } : {}),
        ...(query.q
          ? { OR: [{ tradeNo: { contains: query.q } }, { outTradeNo: { contains: query.q } }] }
          : {}),
      };
      const [total, items] = await Promise.all([
        tx.epayOrder.count({ where }),
        tx.epayOrder.findMany({
          where,
          orderBy: { createdAt: "desc" },
          skip: (query.page - 1) * query.pageSize,
          take: query.pageSize,
        }),
      ]);
      return { items: items.map(serializeEpayOrder), total, page: query.page, pageSize: query.pageSize };
    });
  });

  app.get("/v1/platform/epay/orders/:id", async (req) => {
    await requirePlatform(req, false);
    const { id } = idParam.parse(req.params);
    return withPlatformTransaction(platformPrisma, async (tx) => {
      const order = await tx.epayOrder.findUnique({ where: { id } });
      if (!order) throw notFound("易支付订单不存在");
      const [merchant, channel, logs] = await Promise.all([
        tx.epayMerchant.findUnique({ where: { id: order.merchantId } }),
        order.channelId ? tx.epayChannel.findUnique({ where: { id: order.channelId } }) : null,
        tx.epayCallbackLog.findMany({
          where: { orderId: order.id },
          orderBy: { createdAt: "desc" },
          take: 100,
        }),
      ]);
      return {
        item: serializeEpayOrder(order),
        merchant: merchant ? serializeEpayMerchant(merchant) : null,
        channel: channel ? serializeEpayChannel(channel) : null,
        logs: logs.map(serializeEpayCallbackLog),
      };
    });
  });

  app.post("/v1/platform/epay/orders/:id/confirm", async (req) => {
    const auth = await requirePlatform(req, true);
    const { id } = idParam.parse(req.params);
    const body = z
      .object({ channelTradeNo: z.string().trim().max(160).optional(), note: z.string().trim().max(500).optional() })
      .strict()
      .parse(req.body ?? {});
    const order = await withPlatformTransaction(platformPrisma, (tx) =>
      tx.epayOrder.findUnique({ where: { id } }),
    );
    if (!order) throw notFound("易支付订单不存在");
    const result = await confirmEpayOrderPaid(deps, {
      tradeNo: order.tradeNo,
      channelTradeNo: body.channelTradeNo ?? null,
      direction: "MANUAL_CONFIRM",
      event: "manual.confirm",
      actorId: auth.user.id,
      ip: req.ip,
    });
    await withPlatformTransaction(platformPrisma, (tx) =>
      audit(tx, auth.user.id, "epay.order.manual_confirm", "EpayOrder", id, {
        tradeNo: order.tradeNo,
        duplicate: result.duplicate,
        note: body.note ?? null,
      }),
    );
    return {
      item: serializeEpayOrder(result.order),
      duplicate: result.duplicate,
      ...(result.mallSyncError ? { mallSyncError: result.mallSyncError } : {}),
      ...(result.notify ? { notify: result.notify } : {}),
    };
  });

  app.post("/v1/platform/epay/orders/:id/close", async (req) => {
    const auth = await requirePlatform(req, true);
    const { id } = idParam.parse(req.params);
    const updated = await withPlatformTransaction(platformPrisma, async (tx) => {
      const order = await tx.epayOrder.findUnique({ where: { id } });
      if (!order) throw notFound("易支付订单不存在");
      if (order.status === "CLOSED") return order;
      if (order.status !== "PENDING") throw conflict(`订单状态为 ${order.status}，不能关闭`);
      const closed = await tx.epayOrder.update({
        where: { id },
        data: { status: "CLOSED", closedAt: new Date() },
      });
      await audit(tx, auth.user.id, "epay.order.closed", "EpayOrder", id, { tradeNo: order.tradeNo });
      return closed;
    });
    return { item: serializeEpayOrder(updated) };
  });

  app.post("/v1/platform/epay/orders/:id/resend-notify", async (req) => {
    const auth = await requirePlatform(req, true);
    const { id } = idParam.parse(req.params);
    const order = await withPlatformTransaction(platformPrisma, (tx) =>
      tx.epayOrder.findUnique({ where: { id } }),
    );
    if (!order) throw notFound("易支付订单不存在");
    if (order.status !== "PAID") throw conflict("订单未支付，不能发送成功通知");
    const notify = await notifyEpayMerchant(deps, id);
    await withPlatformTransaction(platformPrisma, (tx) =>
      audit(tx, auth.user.id, "epay.order.notify_resent", "EpayOrder", id, {
        tradeNo: order.tradeNo,
        ok: notify.ok,
      }),
    );
    const refreshed = await withPlatformTransaction(platformPrisma, (tx) =>
      tx.epayOrder.findUnique({ where: { id } }),
    );
    return { item: serializeEpayOrder(refreshed!), notify };
  });

  app.post("/v1/platform/epay/orders/:id/retry-mall-sync", async (req) => {
    const auth = await requirePlatform(req, true);
    const { id } = idParam.parse(req.params);
    const order = await withPlatformTransaction(platformPrisma, (tx) =>
      tx.epayOrder.findUnique({ where: { id } }),
    );
    if (!order) throw notFound("易支付订单不存在");
    if (order.source !== "MALL") throw badRequest("该订单不是商城订单");
    if (order.status !== "PAID") throw conflict("订单未支付，不能同步商城订单");
    const result = await syncMallOrderPaid(deps, order);
    await withPlatformTransaction(platformPrisma, (tx) =>
      audit(tx, auth.user.id, "epay.order.mall_sync_retried", "EpayOrder", id, {
        tradeNo: order.tradeNo,
        alreadyPaid: result.alreadyPaid,
      }),
    );
    return { ok: true, ...result };
  });

  // ---------- 总部管理：结算 ----------
  app.get("/v1/platform/epay/settles", async (req) => {
    await requirePlatform(req, false);
    const query = pagination
      .extend({
        status: z.enum(["PENDING", "APPROVED", "REJECTED", "PAID"]).optional(),
        pid: z.coerce.number().int().positive().optional(),
      })
      .parse(req.query);
    return withPlatformTransaction(platformPrisma, async (tx) => {
      const where = {
        ...(query.status ? { status: query.status } : {}),
        ...(query.pid ? { pid: query.pid } : {}),
      };
      const [total, items] = await Promise.all([
        tx.epaySettle.count({ where }),
        tx.epaySettle.findMany({
          where,
          orderBy: { createdAt: "desc" },
          skip: (query.page - 1) * query.pageSize,
          take: query.pageSize,
        }),
      ]);
      return { items: items.map(serializeEpaySettle), total, page: query.page, pageSize: query.pageSize };
    });
  });

  app.post("/v1/platform/epay/settles", async (req, reply) => {
    const auth = await requirePlatform(req, true);
    const body = z
      .object({
        merchantId: z.string().min(1).max(128),
        amountMinor: z.number().int().positive().max(2_147_483_647),
        account: z.string().trim().min(1).max(500).optional(),
        remark: z.string().trim().max(500).optional(),
      })
      .strict()
      .parse(req.body);
    const created = await withPlatformTransaction(platformPrisma, async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "EpayMerchant" WHERE "id" = ${body.merchantId} FOR UPDATE`;
      const merchant = await tx.epayMerchant.findUnique({ where: { id: body.merchantId } });
      if (!merchant) throw notFound("易支付商户不存在");
      const available = merchant.balanceMinor - merchant.frozenMinor;
      if (body.amountMinor > available) {
        throw conflict(`商户可用余额不足（可用 ${formatMoney(available)} 元）`);
      }
      const account = body.account ?? null;
      const settle = await tx.epaySettle.create({
        data: {
          settleNo: generateEpaySettleNo(),
          merchantId: merchant.id,
          pid: merchant.pid,
          amountMinor: body.amountMinor,
          encryptedAccount: account
            ? encryptSecret(account, config.dataEncryptionKeyring, EPAY_SETTLE_ACCOUNT_CONTEXT)
            : merchant.encryptedSettleAccount,
          accountMasked: account ? maskSettleAccount(account) : merchant.settleAccountMasked,
          remark: body.remark ?? null,
          createdByUserId: auth.user.id,
        },
      });
      await tx.epayMerchant.update({
        where: { id: merchant.id },
        data: { frozenMinor: { increment: body.amountMinor } },
      });
      await audit(tx, auth.user.id, "epay.settle.created", "EpaySettle", settle.id, {
        settleNo: settle.settleNo,
        pid: merchant.pid,
        amountMinor: body.amountMinor,
      });
      return settle;
    });
    return reply.code(201).send({ item: serializeEpaySettle(created) });
  });

  async function reviewSettle(
    req: FastifyRequest,
    action: "approve" | "reject" | "mark-paid",
  ) {
    const auth = await requirePlatform(req, true);
    const { id } = idParam.parse(req.params);
    const body = z
      .object({ note: z.string().trim().max(500).optional() })
      .strict()
      .parse(req.body ?? {});
    const updated = await withPlatformTransaction(platformPrisma, async (tx) => {
      const settle = await tx.epaySettle.findUnique({ where: { id } });
      if (!settle) throw notFound("结算单不存在");
      await tx.$queryRaw`SELECT "id" FROM "EpayMerchant" WHERE "id" = ${settle.merchantId} FOR UPDATE`;
      const now = new Date();
      let next;
      if (action === "approve") {
        if (settle.status !== "PENDING") throw conflict(`结算单状态为 ${settle.status}，不能审核通过`);
        next = await tx.epaySettle.update({
          where: { id },
          data: { status: "APPROVED", reviewedByUserId: auth.user.id, reviewedAt: now, reviewNote: body.note ?? null },
        });
      } else if (action === "reject") {
        if (!["PENDING", "APPROVED"].includes(settle.status)) {
          throw conflict(`结算单状态为 ${settle.status}，不能驳回`);
        }
        await tx.epayMerchant.update({
          where: { id: settle.merchantId },
          data: { frozenMinor: { decrement: settle.amountMinor } },
        });
        next = await tx.epaySettle.update({
          where: { id },
          data: { status: "REJECTED", reviewedByUserId: auth.user.id, reviewedAt: now, reviewNote: body.note ?? null },
        });
      } else {
        if (settle.status !== "APPROVED") throw conflict("结算单须先审核通过才能标记已打款");
        await tx.epayMerchant.update({
          where: { id: settle.merchantId },
          data: {
            balanceMinor: { decrement: settle.amountMinor },
            frozenMinor: { decrement: settle.amountMinor },
          },
        });
        next = await tx.epaySettle.update({
          where: { id },
          data: { status: "PAID", paidAt: now, reviewNote: body.note ?? settle.reviewNote },
        });
      }
      await audit(tx, auth.user.id, `epay.settle.${action}`, "EpaySettle", id, {
        settleNo: settle.settleNo,
        amountMinor: settle.amountMinor,
      });
      return next;
    });
    return { item: serializeEpaySettle(updated) };
  }

  app.post("/v1/platform/epay/settles/:id/approve", (req) => reviewSettle(req, "approve"));
  app.post("/v1/platform/epay/settles/:id/reject", (req) => reviewSettle(req, "reject"));
  app.post("/v1/platform/epay/settles/:id/mark-paid", (req) => reviewSettle(req, "mark-paid"));

  app.get("/v1/platform/epay/callback-logs", async (req) => {
    await requirePlatform(req, false);
    const query = pagination
      .extend({
        direction: z.enum(["INBOUND_CHANNEL", "OUTBOUND_MERCHANT", "MANUAL_CONFIRM"]).optional(),
        status: z.string().trim().max(40).optional(),
        orderId: z.string().trim().max(128).optional(),
      })
      .parse(req.query);
    return withPlatformTransaction(platformPrisma, async (tx) => {
      const where = {
        ...(query.direction ? { direction: query.direction } : {}),
        ...(query.status ? { status: query.status } : {}),
        ...(query.orderId ? { orderId: query.orderId } : {}),
      };
      const [total, items] = await Promise.all([
        tx.epayCallbackLog.count({ where }),
        tx.epayCallbackLog.findMany({
          where,
          orderBy: { createdAt: "desc" },
          skip: (query.page - 1) * query.pageSize,
          take: query.pageSize,
        }),
      ]);
      return { items: items.map(serializeEpayCallbackLog), total, page: query.page, pageSize: query.pageSize };
    });
  });

  // ---------- 总部管理：运营扩展（分组/黑名单/收款码/邀请码/白名单/公告） ----------
  // 配置类表可删除（财务类记录不删）；删除前做引用检查，避免外键冲突裸报错。
  function configRoutes<T extends { id: string }>(options: {
    path: string;
    delegate: string;
    label: string;
    createSchema: z.ZodTypeAny;
    patchSchema: z.ZodTypeAny;
    prepare?: (body: Record<string, unknown>) => Record<string, unknown>;
    listWhere?: (query: Record<string, unknown>) => Record<string, unknown>;
    listQuery?: z.ZodTypeAny;
    assertDeletable?: (
      tx: Parameters<Parameters<typeof withPlatformTransaction>[1]>[0],
      row: T,
    ) => Promise<void>;
  }): void {
    app.get(options.path, async (req) => {
      await requirePlatform(req, false);
      const query = (options.listQuery ?? pagination).parse(req.query) as Record<string, unknown>;
      const page = Number(query.page ?? 1);
      const pageSize = Number(query.pageSize ?? 20);
      return withPlatformTransaction(platformPrisma, async (tx) => {
        const delegate = (tx as unknown as Record<string, never>)[options.delegate] as {
          count: (args: unknown) => Promise<number>;
          findMany: (args: unknown) => Promise<T[]>;
        };
        const where = options.listWhere?.(query) ?? {};
        const [total, items] = await Promise.all([
          delegate.count({ where }),
          delegate.findMany({
            where,
            orderBy: { createdAt: "desc" },
            skip: (page - 1) * pageSize,
            take: pageSize,
          }),
        ]);
        return { items, total, page, pageSize };
      });
    });
    app.post(options.path, async (req, reply) => {
      const auth = await requirePlatform(req, true);
      const body = options.createSchema.parse(req.body) as Record<string, unknown>;
      const data = options.prepare ? options.prepare(body) : body;
      const created = await withPlatformTransaction(platformPrisma, async (tx) => {
        const delegate = (tx as unknown as Record<string, never>)[options.delegate] as {
          create: (args: unknown) => Promise<T>;
        };
        const row = await delegate.create({
          data: { ...data, createdByUserId: auth.user.id },
        });
        await audit(tx, auth.user.id, `epay.${options.delegate}.created`, options.label, row.id);
        return row;
      });
      return reply.code(201).send({ item: created });
    });
    app.patch(`${options.path}/:id`, async (req) => {
      const auth = await requirePlatform(req, true);
      const { id } = idParam.parse(req.params);
      const body = options.patchSchema.parse(req.body) as Record<string, unknown>;
      const data = options.prepare ? options.prepare(body) : body;
      const updated = await withPlatformTransaction(platformPrisma, async (tx) => {
        const delegate = (tx as unknown as Record<string, never>)[options.delegate] as {
          findUnique: (args: unknown) => Promise<T | null>;
          update: (args: unknown) => Promise<T>;
        };
        const existing = await delegate.findUnique({ where: { id } });
        if (!existing) throw notFound(`${options.label}不存在`);
        const row = await delegate.update({ where: { id }, data });
        await audit(tx, auth.user.id, `epay.${options.delegate}.updated`, options.label, id, {
          fields: Object.keys(body),
        });
        return row;
      });
      return { item: updated };
    });
    app.delete(`${options.path}/:id`, async (req) => {
      const auth = await requirePlatform(req, true);
      const { id } = idParam.parse(req.params);
      await withPlatformTransaction(platformPrisma, async (tx) => {
        const delegate = (tx as unknown as Record<string, never>)[options.delegate] as {
          findUnique: (args: unknown) => Promise<T | null>;
          delete: (args: unknown) => Promise<T>;
        };
        const existing = await delegate.findUnique({ where: { id } });
        if (!existing) throw notFound(`${options.label}不存在`);
        await options.assertDeletable?.(tx, existing);
        await delegate.delete({ where: { id } });
        await audit(tx, auth.user.id, `epay.${options.delegate}.deleted`, options.label, id);
      });
      return { ok: true };
    });
  }

  const groupFields = {
    name: z.string().trim().min(1).max(80),
    feeBps: z.number().int().min(0).max(10_000).optional(),
    remark: z.string().trim().max(500).nullable().optional(),
  };
  configRoutes({
    path: "/v1/platform/epay/groups",
    delegate: "epayMerchantGroup",
    label: "EpayMerchantGroup",
    createSchema: z.object(groupFields).strict(),
    patchSchema: z.object({ ...groupFields, name: groupFields.name.optional() }).strict()
      .refine((v) => Object.keys(v).length > 0, "至少提供一项配置"),
    assertDeletable: async (tx, row) => {
      const [merchants, invites] = await Promise.all([
        tx.epayMerchant.count({ where: { groupId: row.id } }),
        tx.epayInviteCode.count({ where: { groupId: row.id } }),
      ]);
      if (merchants > 0 || invites > 0) throw conflict("分组仍被商户或邀请码引用，不能删除");
    },
  });

  const blacklistFields = {
    type: z.enum(["IP", "MERCHANT_PID", "BUYER", "DOMAIN"]),
    value: z.string().trim().min(1).max(255),
    reason: z.string().trim().max(500).nullable().optional(),
    enabled: z.boolean().optional(),
    expiresAt: z.string().datetime().nullable().optional(),
  };
  configRoutes({
    path: "/v1/platform/epay/blacklist",
    delegate: "epayBlacklist",
    label: "EpayBlacklist",
    createSchema: z.object(blacklistFields).strict(),
    patchSchema: z.object({ ...blacklistFields, type: blacklistFields.type.optional(), value: blacklistFields.value.optional() }).strict()
      .refine((v) => Object.keys(v).length > 0, "至少提供一项配置"),
    prepare: (body) => ({
      ...body,
      value: typeof body.value === "string" && body.type === "DOMAIN" ? body.value.toLowerCase() : body.value,
      expiresAt: body.expiresAt ? new Date(body.expiresAt as string) : body.expiresAt,
    }),
    listQuery: pagination.extend({ type: blacklistFields.type.optional() }),
    listWhere: (query) => (query.type ? { type: query.type } : {}),
  });

  const receivingFields = {
    channelId: z.string().min(1).max(128),
    name: z.string().trim().min(1).max(120),
    qrCodeUrl: z.string().trim().max(2000).nullable().optional(),
    accountName: z.string().trim().max(120).nullable().optional(),
    enabled: z.boolean().optional(),
    weight: z.number().int().min(0).max(1000).optional(),
    dailyLimitMinor: z.number().int().min(0).nullable().optional(),
    sort: z.number().int().min(-1000).max(1000).optional(),
    remark: z.string().trim().max(500).nullable().optional(),
  };
  configRoutes({
    path: "/v1/platform/epay/receiving-codes",
    delegate: "epayReceivingCode",
    label: "EpayReceivingCode",
    createSchema: z.object(receivingFields).strict(),
    patchSchema: z.object({ ...receivingFields, channelId: receivingFields.channelId.optional(), name: receivingFields.name.optional() }).strict()
      .refine((v) => Object.keys(v).length > 0, "至少提供一项配置"),
    prepare: (body) => {
      if (typeof body.qrCodeUrl === "string" && body.qrCodeUrl) assertEpayUrl(body.qrCodeUrl, "qrCodeUrl");
      return body;
    },
    listQuery: pagination.extend({ channelId: z.string().max(128).optional() }),
    listWhere: (query) => (query.channelId ? { channelId: query.channelId } : {}),
    assertDeletable: async (tx, row) => {
      const orders = await tx.epayOrder.count({ where: { receivingCodeId: row.id } });
      if (orders > 0) throw conflict("收款码已被订单引用，请停用代替删除");
    },
  });

  const inviteFields = {
    code: z.string().trim().min(4).max(64).regex(/^[A-Za-z0-9_-]+$/).optional(),
    groupId: z.string().min(1).max(128).nullable().optional(),
    maxUses: z.number().int().min(1).max(100_000).optional(),
    enabled: z.boolean().optional(),
    expiresAt: z.string().datetime().nullable().optional(),
    remark: z.string().trim().max(500).nullable().optional(),
  };
  configRoutes({
    path: "/v1/platform/epay/invite-codes",
    delegate: "epayInviteCode",
    label: "EpayInviteCode",
    createSchema: z.object(inviteFields).strict(),
    patchSchema: z.object(inviteFields).strict()
      .refine((v) => Object.keys(v).length > 0, "至少提供一项配置"),
    prepare: (body) => ({
      ...body,
      code: (body.code as string | undefined) ?? generateEpayMerchantKey().slice(0, 12).toUpperCase(),
      expiresAt: body.expiresAt ? new Date(body.expiresAt as string) : body.expiresAt,
    }),
    assertDeletable: async (_tx, row) => {
      if ((row as unknown as { usedCount: number }).usedCount > 0) {
        throw conflict("邀请码已被使用，请停用代替删除");
      }
    },
  });

  const domainFields = {
    merchantId: z.string().min(1).max(128),
    domain: z.string().trim().min(1).max(255),
    type: z.enum(["NOTIFY", "RETURN", "ALL"]).optional(),
    enabled: z.boolean().optional(),
    remark: z.string().trim().max(500).nullable().optional(),
  };
  configRoutes({
    path: "/v1/platform/epay/domain-whitelists",
    delegate: "epayDomainWhitelist",
    label: "EpayDomainWhitelist",
    createSchema: z.object(domainFields).strict(),
    patchSchema: z.object({ ...domainFields, merchantId: domainFields.merchantId.optional(), domain: domainFields.domain.optional() }).strict()
      .refine((v) => Object.keys(v).length > 0, "至少提供一项配置"),
    prepare: (body) => {
      if (typeof body.domain !== "string") return body;
      const raw = body.domain.trim().toLowerCase().replace(/^https?:\/\//, "").split("/")[0].split(":")[0];
      if (!/^[a-z0-9.-]+$/.test(raw) || !raw.includes(".")) throw badRequest("domain 不是有效域名");
      return { ...body, domain: raw };
    },
    listQuery: pagination.extend({ merchantId: z.string().max(128).optional() }),
    listWhere: (query) => (query.merchantId ? { merchantId: query.merchantId } : {}),
  });

  const announcementFields = {
    title: z.string().trim().min(1).max(200),
    content: z.string().trim().min(1).max(5000),
    enabled: z.boolean().optional(),
    pinned: z.boolean().optional(),
    startsAt: z.string().datetime().nullable().optional(),
    endsAt: z.string().datetime().nullable().optional(),
  };
  configRoutes({
    path: "/v1/platform/epay/announcements",
    delegate: "epayAnnouncement",
    label: "EpayAnnouncement",
    createSchema: z.object(announcementFields).strict(),
    patchSchema: z.object({ ...announcementFields, title: announcementFields.title.optional(), content: announcementFields.content.optional() }).strict()
      .refine((v) => Object.keys(v).length > 0, "至少提供一项配置"),
    prepare: (body) => ({
      ...body,
      startsAt: body.startsAt ? new Date(body.startsAt as string) : body.startsAt,
      endsAt: body.endsAt ? new Date(body.endsAt as string) : body.endsAt,
    }),
  });

  app.get("/v1/epay/announcements", async () => {
    const now = new Date();
    const items = await withPlatformTransaction(platformPrisma, (tx) =>
      tx.epayAnnouncement.findMany({
        where: {
          enabled: true,
          AND: [
            { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
            { OR: [{ endsAt: null }, { endsAt: { gte: now } }] },
          ],
        },
        orderBy: [{ pinned: "desc" }, { createdAt: "desc" }],
        take: 50,
        select: { id: true, title: true, content: true, pinned: true, createdAt: true },
      }),
    );
    return { items };
  });

  // 邀请码自助注册商户：pid/key 一次性返回，key 加密存储。
  app.post(
    "/v1/epay/register",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const body = z
        .object({
          inviteCode: z.string().trim().min(4).max(64),
          name: z.string().trim().min(1).max(120),
          contactName: z.string().trim().max(80).optional(),
          contactEmail: z.string().trim().email().max(254).optional(),
          settleAccount: z.string().trim().min(1).max(500).optional(),
        })
        .strict()
        .parse(req.body);
      const key = generateEpayMerchantKey();
      const merchant = await withPlatformTransaction(platformPrisma, async (tx) => {
        const invite = await tx.epayInviteCode.findUnique({ where: { code: body.inviteCode } });
        if (
          !invite ||
          !invite.enabled ||
          (invite.expiresAt && invite.expiresAt <= new Date()) ||
          invite.usedCount >= invite.maxUses
        ) {
          throw new AppError(403, "EPAY_INVITE_INVALID", "邀请码无效、已过期或已用完");
        }
        const consumed = await tx.epayInviteCode.updateMany({
          where: { id: invite.id, usedCount: invite.usedCount },
          data: { usedCount: { increment: 1 } },
        });
        if (consumed.count !== 1) throw conflict("邀请码已被使用，请重试");
        const last = await tx.epayMerchant.findFirst({ orderBy: { pid: "desc" }, select: { pid: true } });
        return tx.epayMerchant.create({
          data: {
            pid: Math.max(1000, (last?.pid ?? 999) + 1),
            name: body.name,
            encryptedKey: encryptEpayMerchantKey(key, config),
            groupId: invite.groupId,
            inviteCodeUsed: invite.code,
            contactName: body.contactName ?? null,
            contactEmail: body.contactEmail ?? null,
            encryptedSettleAccount: body.settleAccount
              ? encryptSecret(body.settleAccount, config.dataEncryptionKeyring, EPAY_SETTLE_ACCOUNT_CONTEXT)
              : null,
            settleAccountMasked: body.settleAccount ? maskSettleAccount(body.settleAccount) : null,
          },
        });
      });
      return reply.code(201).send({
        pid: merchant.pid,
        key,
        name: merchant.name,
        note: "商户 key 仅本次返回，请妥善保存；遗失需联系总部重置",
      });
    },
  );

  // ---------- 投诉 ----------
  app.post(
    "/v1/epay/complaints",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const body = z
        .object({
          trade_no: z.string().trim().min(1).max(64),
          out_trade_no: z.string().trim().min(1).max(128),
          category: z.string().trim().max(60).optional(),
          contact: z.string().trim().min(3).max(200),
          content: z.string().trim().min(1).max(2000),
        })
        .strict()
        .parse(req.body);
      const created = await withPlatformTransaction(platformPrisma, async (tx) => {
        const order = await tx.epayOrder.findUnique({ where: { tradeNo: body.trade_no } });
        if (!order || order.outTradeNo !== body.out_trade_no) {
          throw notFound("订单不存在或订单号不匹配");
        }
        const pending = await tx.epayComplaint.count({
          where: { orderId: order.id, status: { in: ["PENDING", "PROCESSING"] } },
        });
        if (pending >= 5) throw conflict("该订单已有投诉处理中，请勿重复提交");
        return tx.epayComplaint.create({
          data: {
            orderId: order.id,
            merchantId: order.merchantId,
            category: body.category ?? null,
            contact: body.contact,
            content: body.content,
            ip: req.ip,
          },
        });
      });
      return reply.code(201).send({ id: created.id, status: created.status });
    },
  );

  app.get("/v1/platform/epay/complaints", async (req) => {
    await requirePlatform(req, false);
    const query = pagination
      .extend({ status: z.enum(["PENDING", "PROCESSING", "RESOLVED", "REJECTED"]).optional() })
      .parse(req.query);
    return withPlatformTransaction(platformPrisma, async (tx) => {
      const where = query.status ? { status: query.status } : {};
      const [total, items] = await Promise.all([
        tx.epayComplaint.count({ where }),
        tx.epayComplaint.findMany({
          where,
          orderBy: { createdAt: "desc" },
          skip: (query.page - 1) * query.pageSize,
          take: query.pageSize,
        }),
      ]);
      return { items, total, page: query.page, pageSize: query.pageSize };
    });
  });

  app.patch("/v1/platform/epay/complaints/:id", async (req) => {
    const auth = await requirePlatform(req, true);
    const { id } = idParam.parse(req.params);
    const body = z
      .object({
        status: z.enum(["PENDING", "PROCESSING", "RESOLVED", "REJECTED"]),
        reply: z.string().trim().max(2000).nullable().optional(),
      })
      .strict()
      .parse(req.body);
    const updated = await withPlatformTransaction(platformPrisma, async (tx) => {
      const existing = await tx.epayComplaint.findUnique({ where: { id } });
      if (!existing) throw notFound("投诉不存在");
      const row = await tx.epayComplaint.update({
        where: { id },
        data: {
          status: body.status,
          reply: body.reply,
          handledByUserId: auth.user.id,
          handledAt: ["RESOLVED", "REJECTED"].includes(body.status) ? new Date() : existing.handledAt,
        },
      });
      await audit(tx, auth.user.id, "epay.complaint.handled", "EpayComplaint", id, { status: body.status });
      return row;
    });
    return { item: updated };
  });

  // ---------- 分账 ----------
  app.get("/v1/platform/epay/splits", async (req) => {
    await requirePlatform(req, false);
    const query = pagination
      .extend({
        status: z.enum(["PENDING", "EXECUTED", "CANCELLED"]).optional(),
        orderId: z.string().max(128).optional(),
      })
      .parse(req.query);
    return withPlatformTransaction(platformPrisma, async (tx) => {
      const where = {
        ...(query.status ? { status: query.status } : {}),
        ...(query.orderId ? { orderId: query.orderId } : {}),
      };
      const [total, items] = await Promise.all([
        tx.epaySplitRecord.count({ where }),
        tx.epaySplitRecord.findMany({
          where,
          orderBy: { createdAt: "desc" },
          skip: (query.page - 1) * query.pageSize,
          take: query.pageSize,
        }),
      ]);
      return { items, total, page: query.page, pageSize: query.pageSize };
    });
  });

  app.post("/v1/platform/epay/orders/:id/splits", async (req, reply) => {
    const auth = await requirePlatform(req, true);
    const { id } = idParam.parse(req.params);
    const body = z
      .object({
        receiverPid: z.number().int().positive(),
        amountMinor: z.number().int().positive(),
        remark: z.string().trim().max(500).optional(),
      })
      .strict()
      .parse(req.body);
    const created = await withPlatformTransaction(platformPrisma, async (tx) => {
      const order = await tx.epayOrder.findUnique({ where: { id } });
      if (!order) throw notFound("易支付订单不存在");
      if (order.status !== "PAID") throw conflict("只有已支付订单可以分账");
      const receiver = await tx.epayMerchant.findUnique({ where: { pid: body.receiverPid } });
      if (!receiver || receiver.status !== "ACTIVE") throw badRequest("接收商户不存在或已停用");
      if (receiver.id === order.merchantId) throw badRequest("不能分账给订单商户自身");
      const existing = await tx.epaySplitRecord.aggregate({
        where: { orderId: order.id, status: { in: ["PENDING", "EXECUTED"] } },
        _sum: { amountMinor: true },
      });
      if ((existing._sum.amountMinor ?? 0) + body.amountMinor > order.netMinor) {
        throw conflict("分账总额不能超过订单净额");
      }
      const row = await tx.epaySplitRecord.create({
        data: {
          orderId: order.id,
          sourceMerchantId: order.merchantId,
          receiverMerchantId: receiver.id,
          receiverPid: receiver.pid,
          amountMinor: body.amountMinor,
          remark: body.remark ?? null,
          createdByUserId: auth.user.id,
        },
      });
      await audit(tx, auth.user.id, "epay.split.created", "EpaySplitRecord", row.id, {
        tradeNo: order.tradeNo,
        receiverPid: receiver.pid,
        amountMinor: body.amountMinor,
      });
      return row;
    });
    return reply.code(201).send({ item: created });
  });

  app.post("/v1/platform/epay/splits/:id/execute", async (req) => {
    const auth = await requirePlatform(req, true);
    const { id } = idParam.parse(req.params);
    const updated = await withPlatformTransaction(platformPrisma, async (tx) => {
      const split = await tx.epaySplitRecord.findUnique({ where: { id } });
      if (!split) throw notFound("分账记录不存在");
      if (split.status === "EXECUTED") return split;
      if (split.status !== "PENDING") throw conflict(`分账状态为 ${split.status}，不能执行`);
      for (const merchantId of [split.sourceMerchantId, split.receiverMerchantId].sort()) {
        await tx.$queryRaw`SELECT "id" FROM "EpayMerchant" WHERE "id" = ${merchantId} FOR UPDATE`;
      }
      const source = await tx.epayMerchant.findUnique({ where: { id: split.sourceMerchantId } });
      if (!source || source.balanceMinor - source.frozenMinor < split.amountMinor) {
        throw conflict("来源商户可用余额不足，不能执行分账");
      }
      await tx.epayMerchant.update({
        where: { id: split.sourceMerchantId },
        data: { balanceMinor: { decrement: split.amountMinor } },
      });
      await tx.epayMerchant.update({
        where: { id: split.receiverMerchantId },
        data: { balanceMinor: { increment: split.amountMinor } },
      });
      const row = await tx.epaySplitRecord.update({
        where: { id },
        data: { status: "EXECUTED", executedAt: new Date() },
      });
      await audit(tx, auth.user.id, "epay.split.executed", "EpaySplitRecord", id, {
        amountMinor: split.amountMinor,
        receiverPid: split.receiverPid,
      });
      return row;
    });
    return { item: updated };
  });

  app.post("/v1/platform/epay/splits/:id/cancel", async (req) => {
    const auth = await requirePlatform(req, true);
    const { id } = idParam.parse(req.params);
    const updated = await withPlatformTransaction(platformPrisma, async (tx) => {
      const split = await tx.epaySplitRecord.findUnique({ where: { id } });
      if (!split) throw notFound("分账记录不存在");
      if (split.status !== "PENDING") throw conflict(`分账状态为 ${split.status}，不能取消`);
      const row = await tx.epaySplitRecord.update({ where: { id }, data: { status: "CANCELLED" } });
      await audit(tx, auth.user.id, "epay.split.cancelled", "EpaySplitRecord", id);
      return row;
    });
    return { item: updated };
  });

  // ---------- 转账 / 代付 ----------
  app.get("/v1/platform/epay/transfers", async (req) => {
    await requirePlatform(req, false);
    const query = pagination
      .extend({
        status: z.enum(["PENDING", "APPROVED", "REJECTED", "PAID", "FAILED"]).optional(),
        pid: z.coerce.number().int().positive().optional(),
      })
      .parse(req.query);
    return withPlatformTransaction(platformPrisma, async (tx) => {
      const where = {
        ...(query.status ? { status: query.status } : {}),
        ...(query.pid ? { pid: query.pid } : {}),
      };
      const [total, items] = await Promise.all([
        tx.epayTransfer.count({ where }),
        tx.epayTransfer.findMany({
          where,
          orderBy: { createdAt: "desc" },
          skip: (query.page - 1) * query.pageSize,
          take: query.pageSize,
        }),
      ]);
      return { items: items.map(serializeEpayTransfer), total, page: query.page, pageSize: query.pageSize };
    });
  });

  app.post("/v1/platform/epay/transfers", async (req, reply) => {
    const auth = await requirePlatform(req, true);
    const body = z
      .object({
        merchantId: z.string().min(1).max(128),
        amountMinor: z.number().int().positive(),
        feeMinor: z.number().int().min(0).default(0),
        account: z.string().trim().min(1).max(500).optional(),
        remark: z.string().trim().max(500).optional(),
      })
      .strict()
      .parse(req.body);
    const created = await withPlatformTransaction(platformPrisma, async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "EpayMerchant" WHERE "id" = ${body.merchantId} FOR UPDATE`;
      const merchant = await tx.epayMerchant.findUnique({ where: { id: body.merchantId } });
      if (!merchant) throw notFound("易支付商户不存在");
      const total = body.amountMinor + body.feeMinor;
      if (total > merchant.balanceMinor - merchant.frozenMinor) {
        throw conflict("商户可用余额不足（含代付手续费）");
      }
      const row = await tx.epayTransfer.create({
        data: {
          transferNo: `T${generateEpaySettleNo().slice(1)}`,
          merchantId: merchant.id,
          pid: merchant.pid,
          amountMinor: body.amountMinor,
          feeMinor: body.feeMinor,
          encryptedAccount: body.account
            ? encryptSecret(body.account, config.dataEncryptionKeyring, EPAY_SETTLE_ACCOUNT_CONTEXT)
            : merchant.encryptedSettleAccount,
          accountMasked: body.account ? maskSettleAccount(body.account) : merchant.settleAccountMasked,
          remark: body.remark ?? null,
          createdByUserId: auth.user.id,
        },
      });
      await tx.epayMerchant.update({
        where: { id: merchant.id },
        data: { frozenMinor: { increment: total } },
      });
      await audit(tx, auth.user.id, "epay.transfer.created", "EpayTransfer", row.id, {
        transferNo: row.transferNo,
        pid: merchant.pid,
        amountMinor: body.amountMinor,
        feeMinor: body.feeMinor,
      });
      return row;
    });
    return reply.code(201).send({ item: serializeEpayTransfer(created) });
  });

  async function reviewTransfer(req: FastifyRequest, action: "approve" | "reject" | "mark-paid" | "mark-failed") {
    const auth = await requirePlatform(req, true);
    const { id } = idParam.parse(req.params);
    const body = z.object({ note: z.string().trim().max(500).optional() }).strict().parse(req.body ?? {});
    const updated = await withPlatformTransaction(platformPrisma, async (tx) => {
      const transfer = await tx.epayTransfer.findUnique({ where: { id } });
      if (!transfer) throw notFound("代付记录不存在");
      await tx.$queryRaw`SELECT "id" FROM "EpayMerchant" WHERE "id" = ${transfer.merchantId} FOR UPDATE`;
      const total = transfer.amountMinor + transfer.feeMinor;
      const now = new Date();
      let next;
      if (action === "approve") {
        if (transfer.status !== "PENDING") throw conflict(`代付状态为 ${transfer.status}，不能审核通过`);
        next = await tx.epayTransfer.update({
          where: { id },
          data: { status: "APPROVED", reviewedByUserId: auth.user.id, reviewedAt: now, reviewNote: body.note ?? null },
        });
      } else if (action === "reject" || action === "mark-failed") {
        if (!["PENDING", "APPROVED"].includes(transfer.status)) {
          throw conflict(`代付状态为 ${transfer.status}，不能${action === "reject" ? "驳回" : "标记失败"}`);
        }
        await tx.epayMerchant.update({
          where: { id: transfer.merchantId },
          data: { frozenMinor: { decrement: total } },
        });
        next = await tx.epayTransfer.update({
          where: { id },
          data: {
            status: action === "reject" ? "REJECTED" : "FAILED",
            reviewedByUserId: auth.user.id,
            reviewedAt: now,
            reviewNote: body.note ?? null,
          },
        });
      } else {
        if (transfer.status !== "APPROVED") throw conflict("代付须先审核通过才能标记已打款");
        await tx.epayMerchant.update({
          where: { id: transfer.merchantId },
          data: { balanceMinor: { decrement: total }, frozenMinor: { decrement: total } },
        });
        next = await tx.epayTransfer.update({
          where: { id },
          data: { status: "PAID", paidAt: now, reviewNote: body.note ?? transfer.reviewNote },
        });
      }
      await audit(tx, auth.user.id, `epay.transfer.${action}`, "EpayTransfer", id, {
        transferNo: transfer.transferNo,
        amountMinor: transfer.amountMinor,
      });
      return next;
    });
    return { item: serializeEpayTransfer(updated) };
  }

  app.post("/v1/platform/epay/transfers/:id/approve", (req) => reviewTransfer(req, "approve"));
  app.post("/v1/platform/epay/transfers/:id/reject", (req) => reviewTransfer(req, "reject"));
  app.post("/v1/platform/epay/transfers/:id/mark-paid", (req) => reviewTransfer(req, "mark-paid"));
  app.post("/v1/platform/epay/transfers/:id/mark-failed", (req) => reviewTransfer(req, "mark-failed"));

  // ---------- 对外兼容：下单 / 查单 ----------
  async function loadMerchantByPid(pidText: string | undefined) {
    const pid = Number(pidText);
    if (!Number.isInteger(pid) || pid <= 0) throw badRequest("pid 不正确");
    const merchant = await withPlatformTransaction(platformPrisma, (tx) =>
      tx.epayMerchant.findUnique({ where: { pid } }),
    );
    if (!merchant) throw new AppError(404, "EPAY_MERCHANT_NOT_FOUND", "商户不存在");
    return merchant;
  }

  function assertSigned(params: Record<string, string>, key: string): void {
    if ((params.sign_type ?? "MD5").toUpperCase() !== "MD5") {
      throw badRequest("sign_type 只支持 MD5");
    }
    if (!verifyEpaySign(params, key)) {
      throw new AppError(401, "EPAY_INVALID_SIGN", "签名验证失败");
    }
  }

  async function externalCreateOrder(req: FastifyRequest) {
    const params = stringParams(req);
    const merchant = await loadMerchantByPid(params.pid);
    assertSigned(params, decryptEpayMerchantKey(merchant, config));
    const type = parseEpayType(params.type);
    if (!type) throw badRequest("type 只支持 alipay/wxpay/qqpay/bank");
    const moneyMinor = params.money ? parseMoneyToMinor(params.money) : null;
    if (!moneyMinor) throw badRequest("money 金额不正确（元，最多两位小数）");
    const outTradeNo = (params.out_trade_no ?? "").trim();
    if (!outTradeNo || outTradeNo.length > 128) throw badRequest("out_trade_no 不正确");
    const name = (params.name ?? "").trim();
    if (!name || name.length > 255) throw badRequest("name 商品名称不正确");
    const notifyUrl = params.notify_url ? assertEpayUrl(params.notify_url, "notify_url") : null;
    const returnUrl = params.return_url ? assertEpayUrl(params.return_url, "return_url") : null;
    const result = await createEpayOrder(deps, {
      merchant,
      type,
      outTradeNo,
      name,
      moneyMinor,
      notifyUrl,
      returnUrl,
      param: params.param?.slice(0, 500) ?? null,
      clientIp: params.clientip?.slice(0, 64) ?? req.ip,
      device: params.device?.slice(0, 64) ?? null,
      buyer: params.buyer?.slice(0, 128) ?? null,
    });
    return { ...result, merchant };
  }

  function payPageHtml(input: {
    tradeNo: string;
    name: string;
    moneyMinor: number;
    status: string;
    channel: ReturnType<typeof publicChannelPaymentInfo>;
    returnUrl: string | null;
  }): string {
    const channel = input.channel;
    const qr = channel?.qrCodeUrl
      ? `<p><img alt="收款二维码" src="${escapeHtml(channel.qrCodeUrl)}" style="max-width:280px;width:100%"></p>`
      : "";
    const paid = input.status === "PAID";
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>易支付付款</title></head>
<body style="font-family:system-ui,sans-serif;max-width:520px;margin:40px auto;padding:0 16px;color:#1f2937">
<h1 style="font-size:20px">易支付付款</h1>
<p>商品：${escapeHtml(input.name)}</p>
<p>金额：<strong>${formatMoney(input.moneyMinor)} 元</strong></p>
<p>易支付订单号：${escapeHtml(input.tradeNo)}</p>
<p>支付方式：${escapeHtml(channel ? `${channel.name}（${channel.modeLabel}）` : "待分配通道")}</p>
${paid ? "<p><strong>订单已支付成功。</strong></p>" : `${qr}
${channel?.accountName ? `<p>收款账户：${escapeHtml(channel.accountName)}</p>` : ""}
<p>${escapeHtml(channel?.instructions ?? "请按收款信息付款并备注易支付订单号，到账后由总部人工确认。")}</p>
<p style="color:#6b7280">当前为码支付/手动确认兜底通道，付款后需等待人工核对到账确认，请勿重复付款。</p>`}
${input.returnUrl ? `<p><a href="${escapeHtml(input.returnUrl)}">返回商户网站</a></p>` : ""}
</body></html>`;
  }

  function externalError(reply: { code: (n: number) => { send: (b: unknown) => unknown } }, error: unknown) {
    if (error instanceof AppError) {
      const status = error.statusCode >= 500 ? error.statusCode : 200;
      return reply.code(status).send({ code: -1, msg: error.message });
    }
    throw error;
  }

  async function submitHandler(req: FastifyRequest, reply: never) {
    try {
      const { order, channel, merchant } = await externalCreateOrder(req);
      const key = decryptEpayMerchantKey(merchant, config);
      const html = payPageHtml({
        tradeNo: order.tradeNo,
        name: order.name,
        moneyMinor: order.moneyMinor,
        status: order.status,
        channel: publicChannelPaymentInfo(channel, order),
        returnUrl: order.status === "PAID" ? buildEpayReturnUrl(order, key) : order.returnUrl,
      });
      return (reply as { type: (t: string) => { send: (b: string) => unknown } })
        .type("text/html; charset=utf-8")
        .send(html);
    } catch (error) {
      return externalError(reply as never, error);
    }
  }

  async function mapiHandler(req: FastifyRequest, reply: never) {
    try {
      const { order, channel } = await externalCreateOrder(req);
      const payment = publicChannelPaymentInfo(channel, order);
      return {
        code: 1,
        msg: "success",
        trade_no: order.tradeNo,
        out_trade_no: order.outTradeNo,
        payurl: `${config.publicApiUrl}/epay/pay/${order.tradeNo}`,
        qrcode: payment?.qrCodeUrl ?? null,
        urlscheme: null,
        payment,
        manual_confirm: payment?.manualConfirm ?? true,
        note: "当前为码支付/手动确认兜底通道，到账后人工确认",
      };
    } catch (error) {
      return externalError(reply as never, error);
    }
  }

  for (const path of ["/epay/submit.php", "/v1/epay/submit"]) {
    app.get(path, { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, submitHandler as never);
    app.post(path, { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, submitHandler as never);
  }
  for (const path of ["/epay/mapi.php", "/v1/epay/mapi"]) {
    app.get(path, { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, mapiHandler as never);
    app.post(path, { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, mapiHandler as never);
  }

  app.get("/epay/pay/:tradeNo", async (req, reply) => {
    const { tradeNo } = z.object({ tradeNo: z.string().min(1).max(64) }).parse(req.params);
    const loaded = await withPlatformTransaction(platformPrisma, async (tx) => {
      const order = await tx.epayOrder.findUnique({ where: { tradeNo } });
      if (!order) return null;
      const channel = order.channelId
        ? await tx.epayChannel.findUnique({ where: { id: order.channelId } })
        : null;
      return { order, channel };
    });
    if (!loaded) throw notFound("易支付订单不存在");
    return reply
      .type("text/html; charset=utf-8")
      .send(
        payPageHtml({
          tradeNo: loaded.order.tradeNo,
          name: loaded.order.name,
          moneyMinor: loaded.order.moneyMinor,
          status: loaded.order.status,
          channel: publicChannelPaymentInfo(loaded.channel, loaded.order),
          returnUrl: loaded.order.returnUrl,
        }),
      );
  });

  async function queryHandler(req: FastifyRequest, reply: never) {
    try {
      const params = stringParams(req);
      if (params.act && !["order", "query"].includes(params.act)) {
        throw badRequest("act 只支持 order 查单");
      }
      const merchant = await loadMerchantByPid(params.pid);
      const key = decryptEpayMerchantKey(merchant, config);
      // 经典查单用 pid+key；也支持 MD5 签名方式（key 不出商户系统）。
      const keyOk = params.key !== undefined && params.key === key;
      if (!keyOk) assertSigned(params, key);
      const order = await withPlatformTransaction(platformPrisma, async (tx) => {
        if (params.trade_no) {
          const found = await tx.epayOrder.findUnique({ where: { tradeNo: params.trade_no } });
          return found?.merchantId === merchant.id ? found : null;
        }
        if (params.out_trade_no) {
          return tx.epayOrder.findUnique({
            where: {
              merchantId_outTradeNo: { merchantId: merchant.id, outTradeNo: params.out_trade_no },
            },
          });
        }
        return null;
      });
      if (!order) throw new AppError(404, "EPAY_ORDER_NOT_FOUND", "订单不存在");
      return {
        code: 1,
        msg: "success",
        trade_no: order.tradeNo,
        out_trade_no: order.outTradeNo,
        api_trade_no: order.channelTradeNo,
        type: epayTypeName(order.type),
        pid: order.pid,
        addtime: order.createdAt.toISOString(),
        endtime: order.paidAt?.toISOString() ?? null,
        name: order.name,
        money: formatMoney(order.moneyMinor),
        status: order.status === "PAID" ? 1 : 0,
        param: order.param,
        buyer: null,
      };
    } catch (error) {
      return externalError(reply as never, error);
    }
  }

  for (const path of ["/epay/api.php", "/v1/epay/query"]) {
    app.get(path, { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } }, queryHandler as never);
    app.post(path, { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } }, queryHandler as never);
  }

  // ---------- 通道回调（本系统签名约定，非官方协议） ----------
  async function channelNotifyHandler(req: FastifyRequest, reply: never) {
    const { channelId } = z.object({ channelId: z.string().min(1).max(128) }).parse(req.params);
    const params = stringParams(req);
    const text = (body: string, status = 200) =>
      (reply as { code: (n: number) => { type: (t: string) => { send: (b: string) => unknown } } })
        .code(status)
        .type("text/plain; charset=utf-8")
        .send(body);
    const channel = await withPlatformTransaction(platformPrisma, (tx) =>
      tx.epayChannel.findUnique({ where: { id: channelId } }),
    );
    if (!channel) return text("fail", 404);
    const order = params.trade_no
      ? await withPlatformTransaction(platformPrisma, (tx) =>
          tx.epayOrder.findUnique({ where: { tradeNo: params.trade_no } }),
        )
      : null;
    const logRejection = async (reason: string, signatureValid: boolean) => {
      await withPlatformTransaction(platformPrisma, (tx) =>
        tx.epayCallbackLog.create({
          data: {
            orderId: order?.id ?? null,
            merchantId: order?.merchantId ?? null,
            channelId: channel.id,
            direction: "INBOUND_CHANNEL",
            event: "channel.notify_rejected",
            signatureValid,
            status: "REJECTED",
            ip: req.ip,
            payloadHash: createHash("sha256")
              .update(JSON.stringify({ ...params, sign: undefined }))
              .digest("hex"),
            detail: { reason, tradeNo: params.trade_no ?? null },
          },
        }),
      ).catch(() => undefined);
    };
    const channelConfig = decryptEpayChannelConfig(channel, config);
    const notifyKey =
      typeof channelConfig.notifyKey === "string" ? channelConfig.notifyKey : null;
    if (!notifyKey) {
      await logRejection("CHANNEL_NOTIFY_KEY_NOT_CONFIGURED", false);
      return text("fail", 501);
    }
    if (!verifyEpaySign(params, notifyKey)) {
      await logRejection("INVALID_SIGNATURE", false);
      return text("fail", 401);
    }
    if (!order || order.channelId !== channel.id) {
      await logRejection("ORDER_NOT_FOUND_OR_CHANNEL_MISMATCH", true);
      return text("fail", 404);
    }
    if (params.out_trade_no && params.out_trade_no !== order.outTradeNo) {
      await logRejection("OUT_TRADE_NO_MISMATCH", true);
      return text("fail", 400);
    }
    const moneyMinor = params.money ? parseMoneyToMinor(params.money) : null;
    if (moneyMinor !== order.moneyMinor) {
      await logRejection("AMOUNT_MISMATCH", true);
      return text("fail", 400);
    }
    if (params.trade_status !== "TRADE_SUCCESS") {
      await logRejection("TRADE_STATUS_NOT_SUCCESS", true);
      return text("fail", 400);
    }
    try {
      await confirmEpayOrderPaid(deps, {
        tradeNo: order.tradeNo,
        channelTradeNo: params.api_trade_no?.slice(0, 160) ?? null,
        direction: "INBOUND_CHANNEL",
        event: "channel.notify",
        ip: req.ip,
        signatureValid: true,
      });
      return text("success");
    } catch {
      await logRejection("CONFIRM_FAILED", true);
      return text("fail", 409);
    }
  }

  for (const path of ["/epay/notify/:channelId", "/v1/epay/channel-notify/:channelId"]) {
    app.get(path, { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } }, channelNotifyHandler as never);
    app.post(path, { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } }, channelNotifyHandler as never);
  }

  // ---------- 商城对接 ----------
  async function optionalAuth(req: FastifyRequest): Promise<AuthContext | null> {
    try {
      return await requireUser(req, prisma);
    } catch (error) {
      if (error instanceof AppError && error.statusCode === 401) return null;
      throw error;
    }
  }

  app.post(
    "/v1/orders/:orderNo/epay-payments",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const tenant = await resolveTenant(req, prisma, config);
      const { orderNo } = z.object({ orderNo: z.string().min(1).max(80) }).parse(req.params);
      const body = z
        .object({
          type: z.enum(["alipay", "wxpay", "qqpay", "bank"]).default("alipay"),
          accessToken: z.string().min(20).max(200).optional(),
          returnUrl: z.string().url().max(2000).optional(),
        })
        .strict()
        .parse(req.body ?? {});
      const idempotencyKey = req.headers["idempotency-key"];
      if (
        typeof idempotencyKey !== "string" ||
        idempotencyKey.length < 8 ||
        idempotencyKey.length > 128
      ) {
        throw badRequest("创建易支付单必须提供 8 到 128 个字符的 Idempotency-Key");
      }
      const auth = await optionalAuth(req);
      if (auth) assertCsrf(req, auth);
      const order = await withTenantTransaction(prisma, tenant.id, async (tx) => {
        await expireOrderIfNeeded(tx, tenant.id, (await tx.order.findFirst({
          where: { tenantId: tenant.id, orderNo },
          select: { id: true },
        }))?.id ?? "");
        return tx.order.findFirst({ where: { tenantId: tenant.id, orderNo } });
      });
      if (!order) throw notFound("订单不存在");
      const token =
        body.accessToken ??
        (typeof req.headers["x-order-access-token"] === "string"
          ? req.headers["x-order-access-token"]
          : undefined);
      const tokenOk = Boolean(
        token && order.accessTokenHash && hashToken(token) === order.accessTokenHash,
      );
      let customerOk = false;
      if (auth) {
        await ensureTenantCustomer(prisma, tenant, auth.user);
        const customer = await withTenantTransaction(prisma, tenant.id, (tx) =>
          tx.tenantCustomer.findUnique({
            where: { tenantId_userId: { tenantId: tenant.id, userId: auth.user.id } },
            select: { id: true },
          }),
        );
        customerOk = Boolean(customer && order.tenantCustomerId === customer.id);
      }
      if (!tokenOk && !customerOk) {
        throw new AppError(403, "FORBIDDEN", "没有操作该订单的权限");
      }
      if (order.status !== "PENDING_PAYMENT") throw conflict("订单当前状态不能创建支付");
      if (order.currency !== "CNY") throw conflict("易支付仅支持人民币订单");

      const merchant = await withPlatformTransaction(platformPrisma, (tx) =>
        tx.epayMerchant.findFirst({ where: { isMallInternal: true, status: "ACTIVE" } }),
      );
      if (!merchant) {
        throw new AppError(
          409,
          "EPAY_MALL_MERCHANT_NOT_CONFIGURED",
          "商城内置易支付商户未配置，请总部先在易支付管理中创建并标记商城内置商户",
        );
      }
      const suffix = createHash("sha256").update(idempotencyKey).digest("hex").slice(0, 12);
      const { order: epayOrder, channel, created } = await createEpayOrder(deps, {
        merchant,
        type: parseEpayType(body.type)!,
        outTradeNo: `${order.orderNo}-${suffix}`,
        name: `商城订单 ${order.orderNo}`,
        moneyMinor: order.totalMinor,
        returnUrl: body.returnUrl ?? null,
        source: "MALL",
        mallTenantId: tenant.id,
        mallOrderId: order.id,
        clientIp: req.ip,
      });

      // 商城 Payment 关联：与易支付单一一对应，财务视图可见。
      const payment = await withTenantTransaction(prisma, tenant.id, async (tx) => {
        const existing = await tx.payment.findFirst({
          where: { tenantId: tenant.id, provider: "epay", providerTradeId: epayOrder.tradeNo },
        });
        if (existing) return existing;
        return tx.payment.create({
          data: {
            tenantId: tenant.id,
            orderId: order.id,
            provider: "epay",
            method: body.type,
            providerTradeId: epayOrder.tradeNo,
            amountMinor: order.totalMinor,
            currency: order.currency,
            status: epayOrder.status === "PAID" ? "PAID" : "PENDING",
            idempotencyKey: `epay:${epayOrder.tradeNo}`,
            checkoutUrl: `${config.publicApiUrl}/epay/pay/${epayOrder.tradeNo}`,
            expiresAt: epayOrder.expiresAt,
            paidAt: epayOrder.paidAt,
          },
        });
      });
      if (epayOrder.mallPaymentId !== payment.id) {
        await withPlatformTransaction(platformPrisma, (tx) =>
          tx.epayOrder.update({
            where: { id: epayOrder.id },
            data: { mallPaymentId: payment.id },
          }),
        );
      }
      if (epayOrder.status === "PAID" && !epayOrder.mallSyncedAt) {
        await syncMallOrderPaid(deps, { ...epayOrder, mallPaymentId: payment.id });
      }
      const paymentInfo = publicChannelPaymentInfo(channel, epayOrder);
      return reply.code(created ? 201 : 200).send({
        tradeNo: epayOrder.tradeNo,
        outTradeNo: epayOrder.outTradeNo,
        orderNo: order.orderNo,
        type: body.type,
        money: formatMoney(epayOrder.moneyMinor),
        moneyMinor: epayOrder.moneyMinor,
        status: epayOrder.status,
        payUrl: `${config.publicApiUrl}/epay/pay/${epayOrder.tradeNo}`,
        payment: paymentInfo,
        manualConfirm: paymentInfo?.manualConfirm ?? true,
        note: `当前为${channel ? channelModeLabel(channel.mode) : "手动确认"}兜底通道，付款备注订单号，到账确认后商城订单自动标记已支付`,
      });
    },
  );
}
