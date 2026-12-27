import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type {
  EpayCallbackLog,
  EpayChannel,
  EpayChannelType,
  EpayMerchant,
  EpayOrder,
  EpaySettle,
  EpayTransfer,
  Prisma,
  PrismaClient,
} from "@prisma/client";
import type { ApiConfig } from "./config.js";
import { withPlatformTransaction, withTenantTransaction } from "./db.js";
import { AppError, badRequest, conflict, notFound } from "./errors.js";
import { processPaidOrderFulfillment } from "./fulfillment-service.js";
import { recordOrderEvent } from "./order-service.js";
import {
  defaultOutboundHttp,
  type OutboundHttpClient,
} from "./outbound-http.js";
import { adjustPoints, pointsForAmount } from "./points-service.js";
import { processResellerOrder } from "./reseller-service.js";
import { decryptSecret, encryptSecret } from "./secret.js";

/**
 * 易支付系统服务层（参考经典易支付的商户/通道/订单/结算模型自研，
 * 不复制任何 PHP 源码）。
 *
 * 边界与口径：
 * - 五张 Epay* 表为总部平台表，只经 llx_platform 独立 client 访问
 *   （withPlatformTransaction）；租户业务角色无授权，店铺/商家后台
 *   不可见商户 key 密文。商城订单回写经租户事务（RLS 租户上下文）。
 * - 商户 key 需参与 MD5 签名/验签，必须还原明文，故加密存储
 *   （AES-256-GCM，上下文绑定用途），不能只存哈希；明文仅创建/重置
 *   时一次性返回，查询接口永不回显。
 * - 通道真实支付（支付宝/微信/QQ/银行官方协议）未取得凭据与官方
 *   文档前不虚构协议：QR_MANUAL（码支付人工核对）与 MANUAL_CONFIRM
 *   （手动确认）为明确标注的兜底；UPSTREAM 通道下单直接拒绝并说明
 *   真实联调未完成。通道回调只接受本系统定义的 MD5 签名约定
 *   （通道配置 notifyKey），供未来上游适配器/监听程序接入。
 */

export interface EpayDeps {
  prisma: PrismaClient;
  platformPrisma: PrismaClient;
  config: ApiConfig;
  outbound?: OutboundHttpClient;
  random?: () => number;
}

export const EPAY_MERCHANT_KEY_CONTEXT = "epay-merchant-key";
export const EPAY_CHANNEL_CONFIG_CONTEXT = "epay-channel-config";
export const EPAY_SETTLE_ACCOUNT_CONTEXT = "epay-settle-account";

export const EPAY_TYPE_MAP: Record<string, EpayChannelType> = {
  alipay: "ALIPAY",
  wxpay: "WXPAY",
  qqpay: "QQPAY",
  bank: "BANK",
};

export function epayTypeName(type: EpayChannelType): string {
  return type.toLowerCase();
}

export function parseEpayType(value: string | undefined): EpayChannelType | null {
  if (!value) return null;
  return EPAY_TYPE_MAP[value.trim().toLowerCase()] ?? null;
}

/** 经典易支付 money 为元字符串（最多两位小数），内部一律存分。 */
export function parseMoneyToMinor(value: string): number | null {
  const text = value.trim();
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(text)) return null;
  const [yuan, fraction = ""] = text.split(".");
  const minor = Number(yuan) * 100 + Number(fraction.padEnd(2, "0"));
  return Number.isSafeInteger(minor) && minor > 0 ? minor : null;
}

export function formatMoney(minor: number): string {
  return (minor / 100).toFixed(2);
}

/**
 * 经典易支付 MD5 签名：参数按名 ASCII 升序，排除 sign/sign_type 与
 * 空值，拼成 k=v&k=v 后直接追加商户 key 再 MD5（小写十六进制）。
 */
export function epaySign(params: Record<string, string>, key: string): string {
  const canonical = Object.entries(params)
    .filter(([name, value]) => name !== "sign" && name !== "sign_type" && value !== "")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => `${name}=${value}`)
    .join("&");
  return createHash("md5").update(`${canonical}${key}`, "utf8").digest("hex");
}

export function verifyEpaySign(
  params: Record<string, string>,
  key: string,
): boolean {
  const provided = params.sign;
  if (!provided || !/^[0-9a-fA-F]{32}$/.test(provided)) return false;
  const expected = Buffer.from(epaySign(params, key), "utf8");
  const actual = Buffer.from(provided.toLowerCase(), "utf8");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function generateEpayMerchantKey(): string {
  return randomBytes(16).toString("hex");
}

export function generateEpayTradeNo(now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  return `${stamp}${randomBytes(6).toString("hex").toUpperCase()}`;
}

export function generateEpaySettleNo(now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  return `S${stamp}${randomBytes(5).toString("hex").toUpperCase()}`;
}

/** 手续费按基点向上取整到分，避免小额订单费率为零漂移。 */
export function epayFeeMinor(moneyMinor: number, feeBps: number): number {
  if (feeBps <= 0) return 0;
  return Math.min(moneyMinor, Math.ceil((moneyMinor * feeBps) / 10_000));
}

/** 同类型多通道按权重加权随机轮询；权重为 0 的通道不参与。 */
export function pickWeightedChannel<T extends { weight: number }>(
  channels: T[],
  random: () => number = Math.random,
): T | null {
  const eligible = channels.filter((channel) => channel.weight > 0);
  const total = eligible.reduce((sum, channel) => sum + channel.weight, 0);
  if (total <= 0) return null;
  let cursor = random() * total;
  for (const channel of eligible) {
    cursor -= channel.weight;
    if (cursor < 0) return channel;
  }
  return eligible[eligible.length - 1];
}

export function maskSettleAccount(account: string): string {
  const text = account.trim();
  if (text.length <= 4) return "****";
  return `${text.slice(0, 2)}****${text.slice(-4)}`;
}

export function encryptEpayMerchantKey(key: string, config: ApiConfig): string {
  return encryptSecret(key, config.dataEncryptionKeyring, EPAY_MERCHANT_KEY_CONTEXT);
}

export function decryptEpayMerchantKey(merchant: EpayMerchant, config: ApiConfig): string {
  return decryptSecret(merchant.encryptedKey, config.dataEncryptionKeyring, EPAY_MERCHANT_KEY_CONTEXT);
}

export function encryptEpayChannelConfig(
  value: Record<string, unknown>,
  config: ApiConfig,
): string {
  return encryptSecret(JSON.stringify(value), config.dataEncryptionKeyring, EPAY_CHANNEL_CONFIG_CONTEXT);
}

export function decryptEpayChannelConfig(
  channel: EpayChannel,
  config: ApiConfig,
): Record<string, unknown> {
  if (!channel.encryptedConfig) return {};
  const parsed = JSON.parse(
    decryptSecret(channel.encryptedConfig, config.dataEncryptionKeyring, EPAY_CHANNEL_CONFIG_CONTEXT),
  ) as unknown;
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

export function channelModeLabel(mode: EpayChannel["mode"]): string {
  if (mode === "QR_MANUAL") return "码支付（人工核对到账）";
  if (mode === "MANUAL_CONFIRM") return "手动确认到账";
  return "上游通道（真实联调未完成）";
}

export function serializeEpayMerchant(merchant: EpayMerchant) {
  const { encryptedKey: _key, encryptedSettleAccount: _account, ...rest } = merchant;
  return {
    ...rest,
    availableMinor: merchant.balanceMinor - merchant.frozenMinor,
    keyConfigured: true,
  };
}

export function serializeEpayChannel(channel: EpayChannel) {
  const { encryptedConfig: _config, ...rest } = channel;
  return {
    ...rest,
    modeLabel: channelModeLabel(channel.mode),
    manualConfirm: channel.mode !== "UPSTREAM",
    integrationNote:
      channel.mode === "UPSTREAM"
        ? "上游官方协议尚未联调，该通道不能下单"
        : "无上游凭据时的兜底通道，到账后由总部人工确认",
  };
}

export function serializeEpayOrder(order: EpayOrder) {
  return {
    ...order,
    typeName: epayTypeName(order.type),
    money: formatMoney(order.moneyMinor),
    fee: formatMoney(order.feeMinor),
    net: formatMoney(order.netMinor),
    statusCode: order.status === "PAID" ? 1 : 0,
  };
}

export function serializeEpaySettle(settle: EpaySettle) {
  const { encryptedAccount: _account, ...rest } = settle;
  return { ...rest, amount: formatMoney(settle.amountMinor) };
}

export function serializeEpayCallbackLog(log: EpayCallbackLog) {
  return log;
}

export function serializeEpayTransfer(transfer: EpayTransfer) {
  const { encryptedAccount: _account, ...rest } = transfer;
  return { ...rest, amount: formatMoney(transfer.amountMinor), fee: formatMoney(transfer.feeMinor) };
}

type PlatformTx = Prisma.TransactionClient;

function hostOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** 风控黑名单拦截：IP / 商户 pid / 付款人 / 回调域名命中启用且未过期条目即拒绝。 */
export async function assertEpayNotBlacklisted(
  tx: PlatformTx,
  input: { pid: number; clientIp?: string | null; buyer?: string | null; notifyUrl?: string | null; returnUrl?: string | null },
): Promise<void> {
  const candidates: Array<{ type: "IP" | "MERCHANT_PID" | "BUYER" | "DOMAIN"; value: string }> = [
    { type: "MERCHANT_PID", value: String(input.pid) },
  ];
  if (input.clientIp) candidates.push({ type: "IP", value: input.clientIp });
  if (input.buyer) candidates.push({ type: "BUYER", value: input.buyer });
  for (const host of [hostOf(input.notifyUrl), hostOf(input.returnUrl)]) {
    if (host) candidates.push({ type: "DOMAIN", value: host });
  }
  const hits = await tx.epayBlacklist.findMany({
    where: { enabled: true, OR: candidates },
  });
  const now = new Date();
  if (hits.some((hit) => !hit.expiresAt || hit.expiresAt > now)) {
    throw new AppError(403, "EPAY_BLACKLISTED", "请求已被风控黑名单拦截");
  }
}

/** 域名白名单：商户配置了启用白名单时，notify/return 域名须命中（支持子域名）。 */
export async function assertEpayDomainWhitelisted(
  tx: PlatformTx,
  merchantId: string,
  input: { notifyUrl?: string | null; returnUrl?: string | null },
): Promise<void> {
  const entries = await tx.epayDomainWhitelist.findMany({
    where: { merchantId, enabled: true },
  });
  if (entries.length === 0) return;
  const matches = (host: string, kind: "NOTIFY" | "RETURN") =>
    entries.some(
      (entry) =>
        (entry.type === "ALL" || entry.type === kind) &&
        (host === entry.domain || host.endsWith(`.${entry.domain}`)),
    );
  const notifyHost = hostOf(input.notifyUrl);
  if (notifyHost && !matches(notifyHost, "NOTIFY")) {
    throw new AppError(403, "EPAY_DOMAIN_NOT_WHITELISTED", "notify_url 域名不在商户域名白名单内");
  }
  const returnHost = hostOf(input.returnUrl);
  if (returnHost && !matches(returnHost, "RETURN")) {
    throw new AppError(403, "EPAY_DOMAIN_NOT_WHITELISTED", "return_url 域名不在商户域名白名单内");
  }
}

/** 付款页/下单响应中的通道公开信息（不含任何密钥配置）。 */
export function publicChannelPaymentInfo(channel: EpayChannel | null, order?: EpayOrder | null) {
  if (!channel) return null;
  return {
    code: channel.code,
    name: channel.name,
    type: epayTypeName(channel.type),
    mode: channel.mode,
    modeLabel: channelModeLabel(channel.mode),
    manualConfirm: channel.mode !== "UPSTREAM",
    qrCodeUrl: order?.receivingQrCodeUrl ?? channel.qrCodeUrl,
    accountName: order?.receivingAccountName ?? channel.accountName,
    receivingCodeId: order?.receivingCodeId ?? null,
    instructions:
      channel.instructions ??
      (channel.mode === "QR_MANUAL"
        ? "请扫码付款并在备注填写易支付订单号，到账后由总部人工确认"
        : "请按收款信息付款并备注易支付订单号，到账后由总部人工确认"),
  };
}

export interface CreateEpayOrderInput {
  merchant: EpayMerchant;
  type: EpayChannelType;
  outTradeNo: string;
  name: string;
  moneyMinor: number;
  notifyUrl?: string | null;
  returnUrl?: string | null;
  param?: string | null;
  clientIp?: string | null;
  device?: string | null;
  buyer?: string | null;
  source?: "EXTERNAL" | "MALL";
  mallTenantId?: string | null;
  mallOrderId?: string | null;
  mallPaymentId?: string | null;
  expiresMinutes?: number;
}

export async function createEpayOrder(
  deps: EpayDeps,
  input: CreateEpayOrderInput,
): Promise<{ order: EpayOrder; channel: EpayChannel | null; created: boolean }> {
  const source = input.source ?? "EXTERNAL";
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await withPlatformTransaction(deps.platformPrisma, async (tx) => {
        const merchant = await tx.epayMerchant.findUnique({ where: { id: input.merchant.id } });
        if (!merchant || merchant.status !== "ACTIVE") {
          throw new AppError(403, "EPAY_MERCHANT_DISABLED", "易支付商户不存在或已停用");
        }
        await assertEpayNotBlacklisted(tx, {
          pid: merchant.pid,
          clientIp: input.clientIp,
          buyer: input.buyer,
          notifyUrl: input.notifyUrl,
          returnUrl: input.returnUrl,
        });
        await assertEpayDomainWhitelisted(tx, merchant.id, {
          notifyUrl: input.notifyUrl,
          returnUrl: input.returnUrl,
        });
        const existing = await tx.epayOrder.findUnique({
          where: {
            merchantId_outTradeNo: { merchantId: merchant.id, outTradeNo: input.outTradeNo },
          },
        });
        if (existing) {
          if (
            existing.moneyMinor !== input.moneyMinor ||
            existing.type !== input.type ||
            existing.source !== source ||
            (existing.mallOrderId ?? null) !== (input.mallOrderId ?? null)
          ) {
            throw conflict("out_trade_no 已用于不同参数的易支付订单");
          }
          const channel = existing.channelId
            ? await tx.epayChannel.findUnique({ where: { id: existing.channelId } })
            : null;
          return { order: existing, channel, created: false };
        }

        const channels = await tx.epayChannel.findMany({
          where: { type: input.type, enabled: true },
          orderBy: [{ sort: "asc" }, { createdAt: "asc" }],
        });
        const usable: EpayChannel[] = [];
        for (const channel of channels) {
          if (channel.mode === "UPSTREAM" || channel.weight <= 0) continue;
          if (channel.minAmountMinor !== null && input.moneyMinor < channel.minAmountMinor) continue;
          if (channel.maxAmountMinor !== null && input.moneyMinor > channel.maxAmountMinor) continue;
          if (channel.dailyLimitMinor !== null) {
            const start = new Date();
            start.setHours(0, 0, 0, 0);
            const today = await tx.epayOrder.aggregate({
              where: { channelId: channel.id, status: "PAID", paidAt: { gte: start } },
              _sum: { moneyMinor: true },
            });
            if ((today._sum.moneyMinor ?? 0) + input.moneyMinor > channel.dailyLimitMinor) continue;
          }
          usable.push(channel);
        }
        const channel = pickWeightedChannel(usable, deps.random);
        if (!channel) {
          if (channels.some((item) => item.mode === "UPSTREAM")) {
            throw new AppError(
              501,
              "EPAY_UPSTREAM_NOT_INTEGRATED",
              "该支付类型的上游通道真实联调未完成（未取得官方凭据与文档），且无可用的码支付/手动确认兜底通道",
            );
          }
          throw new AppError(
            409,
            "EPAY_NO_CHANNEL",
            "该支付类型暂无可用通道（通道未启用、权重为 0、金额超限或已达日限额）",
          );
        }
        // 费率优先级：商户单独覆盖 > 商户分组 > 通道费率。
        const group = merchant.groupId
          ? await tx.epayMerchantGroup.findUnique({ where: { id: merchant.groupId } })
          : null;
        const feeBps = merchant.feeBpsOverride ?? group?.feeBps ?? channel.feeBps;
        // 收款码轮询：通道下启用码按权重选择（日限额已满的跳过），快照到订单。
        const codes = await tx.epayReceivingCode.findMany({
          where: { channelId: channel.id, enabled: true },
          orderBy: [{ sort: "asc" }, { createdAt: "asc" }],
        });
        const usableCodes = [];
        for (const code of codes) {
          if (code.weight <= 0) continue;
          if (code.dailyLimitMinor !== null) {
            const start = new Date();
            start.setHours(0, 0, 0, 0);
            const today = await tx.epayOrder.aggregate({
              where: { receivingCodeId: code.id, status: "PAID", paidAt: { gte: start } },
              _sum: { moneyMinor: true },
            });
            if ((today._sum.moneyMinor ?? 0) + input.moneyMinor > code.dailyLimitMinor) continue;
          }
          usableCodes.push(code);
        }
        const receivingCode = pickWeightedChannel(usableCodes, deps.random);
        const feeMinor = epayFeeMinor(input.moneyMinor, feeBps);
        const order = await tx.epayOrder.create({
          data: {
            tradeNo: generateEpayTradeNo(),
            outTradeNo: input.outTradeNo,
            merchantId: merchant.id,
            pid: merchant.pid,
            type: input.type,
            channelId: channel.id,
            source,
            name: input.name,
            moneyMinor: input.moneyMinor,
            feeMinor,
            netMinor: input.moneyMinor - feeMinor,
            notifyUrl: input.notifyUrl ?? null,
            returnUrl: input.returnUrl ?? null,
            param: input.param ?? null,
            clientIp: input.clientIp ?? null,
            device: input.device ?? null,
            buyer: input.buyer ?? null,
            receivingCodeId: receivingCode?.id ?? null,
            receivingQrCodeUrl: receivingCode?.qrCodeUrl ?? channel.qrCodeUrl,
            receivingAccountName: receivingCode?.accountName ?? channel.accountName,
            notifyStatus:
              source === "MALL" || !input.notifyUrl ? "NOT_REQUIRED" : "PENDING",
            expiresAt: new Date(Date.now() + (input.expiresMinutes ?? 30) * 60_000),
            mallTenantId: input.mallTenantId ?? null,
            mallOrderId: input.mallOrderId ?? null,
            mallPaymentId: input.mallPaymentId ?? null,
          },
        });
        return { order, channel, created: true };
      });
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? String((error as { code: unknown }).code)
          : null;
      // trade_no 随机冲突或并发同 out_trade_no：重试后走既有订单分支。
      if (code === "P2002" && attempt < 2) continue;
      throw error;
    }
  }
  throw conflict("易支付订单创建冲突，请重试");
}

export function buildEpayCallbackParams(
  order: EpayOrder,
  key: string,
): Record<string, string> {
  const params: Record<string, string> = {
    pid: String(order.pid),
    trade_no: order.tradeNo,
    out_trade_no: order.outTradeNo,
    type: epayTypeName(order.type),
    name: order.name,
    money: formatMoney(order.moneyMinor),
    trade_status: order.status === "PAID" ? "TRADE_SUCCESS" : "WAIT_BUYER_PAY",
  };
  if (order.param) params.param = order.param;
  params.sign = epaySign(params, key);
  params.sign_type = "MD5";
  return params;
}

export function buildEpayReturnUrl(order: EpayOrder, key: string): string | null {
  if (!order.returnUrl) return null;
  try {
    const url = new URL(order.returnUrl);
    for (const [name, value] of Object.entries(buildEpayCallbackParams(order, key))) {
      url.searchParams.set(name, value);
    }
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * 向商户 notify_url 发送签名通知（GET，经典易支付口径）。
 * 成功判定：HTTP 2xx 且响应体去空白后为 success（不区分大小写）。
 * 目标为商户自填地址，必须经 SSRF 安全出站客户端；生产仅 https
 * 公网，非生产放行 http/内网便于本地联调。失败只落日志与状态，
 * 不抛错阻断入账，总部可在后台重发。
 */
export async function notifyEpayMerchant(
  deps: EpayDeps,
  orderId: string,
): Promise<{ ok: boolean; skipped?: boolean; httpStatus?: number; error?: string }> {
  const loaded = await withPlatformTransaction(deps.platformPrisma, async (tx) => {
    const order = await tx.epayOrder.findUnique({ where: { id: orderId } });
    if (!order) return null;
    const merchant = await tx.epayMerchant.findUnique({ where: { id: order.merchantId } });
    return merchant ? { order, merchant } : null;
  });
  if (!loaded) return { ok: false, error: "订单或商户不存在" };
  const { order, merchant } = loaded;
  if (order.source === "MALL" || !order.notifyUrl) {
    return { ok: true, skipped: true };
  }
  if (order.status !== "PAID") return { ok: false, error: "订单未支付，不发送成功通知" };

  const params = buildEpayCallbackParams(order, decryptEpayMerchantKey(merchant, deps.config));
  let url: string;
  try {
    const target = new URL(order.notifyUrl);
    for (const [name, value] of Object.entries(params)) target.searchParams.set(name, value);
    url = target.toString();
  } catch {
    url = order.notifyUrl;
  }
  const outbound = deps.outbound ?? defaultOutboundHttp;
  const local = deps.config.nodeEnv !== "production";
  let httpStatus: number | undefined;
  let responseBody = "";
  let errorMessage: string | undefined;
  try {
    const response = await outbound.request(
      { method: "GET", url, timeoutMs: 10_000, maxResponseBytes: 64 * 1024 },
      { allowHttp: local, allowPrivate: local },
    );
    httpStatus = response.status;
    responseBody = response.body.slice(0, 500);
  } catch (error) {
    errorMessage = error instanceof Error ? error.message : "通知请求失败";
  }
  const ok =
    httpStatus !== undefined &&
    httpStatus >= 200 &&
    httpStatus < 300 &&
    responseBody.trim().toLowerCase() === "success";
  await withPlatformTransaction(deps.platformPrisma, async (tx) => {
    await tx.epayOrder.update({
      where: { id: order.id },
      data: {
        notifyStatus: ok ? "SUCCESS" : "FAILED",
        notifyAttempts: { increment: 1 },
        lastNotifyAt: new Date(),
      },
    });
    await tx.epayCallbackLog.create({
      data: {
        orderId: order.id,
        merchantId: merchant.id,
        channelId: order.channelId,
        direction: "OUTBOUND_MERCHANT",
        event: "merchant.notify",
        signatureValid: true,
        status: ok ? "SUCCESS" : "FAILED",
        httpStatus: httpStatus ?? null,
        responseBody: responseBody || null,
        detail: {
          tradeNo: order.tradeNo,
          outTradeNo: order.outTradeNo,
          ...(errorMessage ? { error: errorMessage.slice(0, 300) } : {}),
        },
      },
    });
  });
  return { ok, httpStatus, ...(errorMessage ? { error: errorMessage } : {}) };
}

/**
 * 商城订单回写：易支付订单已支付后，在租户事务内把商城订单
 * PENDING_PAYMENT -> PAID（CAS），同步/补建商城 Payment、积分、
 * 订单事件与 order.paid outbox。幂等：重复调用不重复入账。
 * 商城订单已取消/过期/金额不一致时抛错，由调用方记录待人工处理，
 * 不回滚已确认的易支付入账。
 */
export async function syncMallOrderPaid(
  deps: EpayDeps,
  epayOrder: EpayOrder,
): Promise<{ synced: boolean; alreadyPaid: boolean }> {
  if (!epayOrder.mallTenantId || !epayOrder.mallOrderId) {
    return { synced: false, alreadyPaid: false };
  }
  const tenantId = epayOrder.mallTenantId;
  const result = await withTenantTransaction(deps.prisma, tenantId, async (tx) => {
    const order = await tx.order.findFirst({
      where: { id: epayOrder.mallOrderId!, tenantId },
    });
    if (!order) throw notFound("关联的商城订单不存在");
    if (order.totalMinor !== epayOrder.moneyMinor) {
      throw conflict("易支付金额与商城订单金额不一致，需人工核对");
    }
    const paidAt = epayOrder.paidAt ?? new Date();
    let alreadyPaid = order.status !== "PENDING_PAYMENT";
    if (order.status === "PENDING_PAYMENT") {
      const updated = await tx.order.updateMany({
        where: { id: order.id, tenantId, status: "PENDING_PAYMENT" },
        data: {
          status: "PAID",
          paidAt,
          pointsEarned: order.userId ? pointsForAmount(order.totalMinor) : 0,
        },
      });
      if (updated.count === 1) {
        alreadyPaid = false;
        if (order.userId) {
          const pointsEarned = pointsForAmount(order.totalMinor);
          if (pointsEarned > 0) {
            await adjustPoints(tx, {
              tenantId,
              userId: order.userId,
              points: pointsEarned,
              type: "ORDER_EARNED",
              orderId: order.id,
              description: `订单 ${order.orderNo} 消费积分`,
              dedupeKey: `order-points-earned:${order.id}`,
            });
          }
        }
        await recordOrderEvent(tx, {
          tenantId,
          orderId: order.id,
          fromStatus: "PENDING_PAYMENT",
          toStatus: "PAID",
          actorType: "EPAY",
          actorId: epayOrder.tradeNo,
          reason: "易支付支付成功",
          detail: { tradeNo: epayOrder.tradeNo, outTradeNo: epayOrder.outTradeNo },
        });
        await tx.outboxEvent.create({
          data: {
            tenantId,
            aggregateType: "ORDER",
            aggregateId: order.id,
            eventType: "order.paid",
            dedupeKey: `order-paid:${order.id}`,
            payload: { orderId: order.id, orderNo: order.orderNo, epayTradeNo: epayOrder.tradeNo },
          },
        });
      } else {
        const refreshed = await tx.order.findFirst({ where: { id: order.id, tenantId } });
        alreadyPaid = refreshed?.status !== "PENDING_PAYMENT";
        if (!refreshed || refreshed.status === "PENDING_PAYMENT") {
          throw conflict("商城订单状态更新冲突，请重试同步");
        }
        if (["CANCELLED", "EXPIRED"].includes(refreshed.status)) {
          throw conflict(`商城订单已${refreshed.status === "CANCELLED" ? "取消" : "过期"}，易支付已到账需人工退款核对`);
        }
      }
    } else if (["CANCELLED", "EXPIRED"].includes(order.status)) {
      throw conflict(`商城订单已${order.status === "CANCELLED" ? "取消" : "过期"}，易支付已到账需人工退款核对`);
    }

    // 商城 Payment 同步：优先按创建时关联 id，其次按 trade_no，
    // 都不存在时补建（provider=epay），保证商城财务视图完整。
    let payment = epayOrder.mallPaymentId
      ? await tx.payment.findFirst({ where: { id: epayOrder.mallPaymentId, tenantId } })
      : null;
    if (!payment) {
      payment = await tx.payment.findFirst({
        where: { tenantId, provider: "epay", providerTradeId: epayOrder.tradeNo },
      });
    }
    if (!payment) {
      payment = await tx.payment.create({
        data: {
          tenantId,
          orderId: order.id,
          provider: "epay",
          method: epayTypeName(epayOrder.type),
          providerTradeId: epayOrder.tradeNo,
          amountMinor: epayOrder.moneyMinor,
          currency: order.currency,
          status: "PAID",
          idempotencyKey: `epay:${epayOrder.tradeNo}`,
          paidAt,
        },
      });
    } else if (payment.status === "PENDING") {
      await tx.payment.update({
        where: { id: payment.id },
        data: { status: "PAID", providerTradeId: epayOrder.tradeNo, paidAt },
      });
    }
    await tx.paymentLog.create({
      data: {
        tenantId,
        paymentId: payment.id,
        level: "info",
        event: "epay.payment_succeeded",
        message: "易支付支付成功，商城订单已标记为已支付",
        detail: { tradeNo: epayOrder.tradeNo, outTradeNo: epayOrder.outTradeNo },
      },
    });
    return { orderId: order.id, alreadyPaid };
  });

  await withPlatformTransaction(deps.platformPrisma, (tx) =>
    tx.epayOrder.update({
      where: { id: epayOrder.id },
      data: { mallSyncedAt: new Date() },
    }),
  );
  // 发货/分销处理失败不阻断入账与商户通知，记录后可由后台重试同步。
  try {
    const tenant = await deps.prisma.tenant.findUnique({ where: { id: tenantId } });
    if (tenant) {
      await processPaidOrderFulfillment(deps.prisma, deps.config, tenant, result.orderId);
      await processResellerOrder(deps.prisma, tenant, result.orderId);
    }
  } catch (error) {
    await withPlatformTransaction(deps.platformPrisma, (tx) =>
      tx.epayCallbackLog.create({
        data: {
          orderId: epayOrder.id,
          merchantId: epayOrder.merchantId,
          channelId: epayOrder.channelId,
          direction: "MANUAL_CONFIRM",
          event: "mall.fulfillment_failed",
          status: "FAILED",
          detail: {
            error: error instanceof Error ? error.message.slice(0, 300) : "发货处理失败",
          },
        },
      }),
    ).catch(() => undefined);
  }
  return { synced: true, alreadyPaid: result.alreadyPaid };
}

export interface ConfirmEpayPaidInput {
  tradeNo: string;
  channelTradeNo?: string | null;
  direction: "INBOUND_CHANNEL" | "MANUAL_CONFIRM";
  event: string;
  actorId?: string;
  ip?: string | null;
  signatureValid?: boolean;
}

/**
 * 确认易支付订单已支付（通道回调验签通过或总部人工确认共用）：
 * 平台事务内 CAS PENDING -> PAID 并给商户余额入账净额，重复确认
 * 幂等不重复入账；随后回写商城订单 / 通知商户，失败分别记录，
 * 可由后台重发通知或重试商城同步。
 */
export async function confirmEpayOrderPaid(
  deps: EpayDeps,
  input: ConfirmEpayPaidInput,
): Promise<{
  order: EpayOrder;
  duplicate: boolean;
  mallSyncError?: string;
  notify?: { ok: boolean; skipped?: boolean; httpStatus?: number; error?: string };
}> {
  const outcome = await withPlatformTransaction(deps.platformPrisma, async (tx) => {
    const order = await tx.epayOrder.findUnique({ where: { tradeNo: input.tradeNo } });
    if (!order) throw notFound("易支付订单不存在");
    if (order.status === "PAID") return { order, duplicate: true };
    if (order.status !== "PENDING") {
      throw conflict(`易支付订单当前状态为 ${order.status}，不能确认支付`);
    }
    const paidAt = new Date();
    const updated = await tx.epayOrder.updateMany({
      where: { id: order.id, status: "PENDING" },
      data: {
        status: "PAID",
        paidAt,
        channelTradeNo: input.channelTradeNo ?? order.channelTradeNo,
      },
    });
    if (updated.count !== 1) {
      const refreshed = await tx.epayOrder.findUnique({ where: { id: order.id } });
      if (refreshed?.status === "PAID") return { order: refreshed, duplicate: true };
      throw conflict("易支付订单状态更新冲突，请重试");
    }
    await tx.epayMerchant.update({
      where: { id: order.merchantId },
      data: { balanceMinor: { increment: order.netMinor } },
    });
    await tx.epayCallbackLog.create({
      data: {
        orderId: order.id,
        merchantId: order.merchantId,
        channelId: order.channelId,
        direction: input.direction,
        event: input.event,
        signatureValid: input.signatureValid ?? null,
        status: "SUCCESS",
        ip: input.ip ?? null,
        detail: {
          tradeNo: order.tradeNo,
          outTradeNo: order.outTradeNo,
          moneyMinor: order.moneyMinor,
          feeMinor: order.feeMinor,
          netMinor: order.netMinor,
          ...(input.actorId ? { actorId: input.actorId } : {}),
          ...(input.channelTradeNo ? { channelTradeNo: input.channelTradeNo } : {}),
        },
      },
    });
    const paid = await tx.epayOrder.findUnique({ where: { id: order.id } });
    return { order: paid!, duplicate: false };
  });

  let mallSyncError: string | undefined;
  if (outcome.order.source === "MALL" && !outcome.order.mallSyncedAt) {
    try {
      await syncMallOrderPaid(deps, outcome.order);
    } catch (error) {
      mallSyncError = error instanceof Error ? error.message : "商城订单同步失败";
      await withPlatformTransaction(deps.platformPrisma, (tx) =>
        tx.epayCallbackLog.create({
          data: {
            orderId: outcome.order.id,
            merchantId: outcome.order.merchantId,
            channelId: outcome.order.channelId,
            direction: "MANUAL_CONFIRM",
            event: "mall.sync_failed",
            status: "FAILED",
            detail: { error: mallSyncError!.slice(0, 300) },
          },
        }),
      ).catch(() => undefined);
    }
  }
  let notify: Awaited<ReturnType<typeof notifyEpayMerchant>> | undefined;
  if (
    outcome.order.source === "EXTERNAL" &&
    outcome.order.notifyUrl &&
    outcome.order.notifyStatus !== "SUCCESS"
  ) {
    notify = await notifyEpayMerchant(deps, outcome.order.id);
  }
  const refreshed = await withPlatformTransaction(deps.platformPrisma, (tx) =>
    tx.epayOrder.findUnique({ where: { id: outcome.order.id } }),
  );
  return {
    order: refreshed ?? outcome.order,
    duplicate: outcome.duplicate,
    ...(mallSyncError ? { mallSyncError } : {}),
    ...(notify ? { notify } : {}),
  };
}

export function assertEpayUrl(value: string, field: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw badRequest(`${field} 不是有效 URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw badRequest(`${field} 只允许 http/https`);
  }
  if (url.username || url.password) throw badRequest(`${field} 不得包含账号密码`);
  return url.toString();
}
