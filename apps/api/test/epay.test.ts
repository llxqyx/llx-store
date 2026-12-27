import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { hashToken } from "../src/auth.js";
import type { ApiConfig } from "../src/config.js";
import {
  epayFeeMinor,
  epaySign,
  formatMoney,
  parseMoneyToMinor,
  pickWeightedChannel,
  verifyEpaySign,
} from "../src/epay-service.js";
import { createFakePrisma, type FakePrisma } from "./helpers/fake-prisma.js";
import { testSecretFields } from "./helpers/test-config.js";

/**
 * 易支付系统测试：商户/通道/分组/收款码/黑名单/白名单/邀请码/
 * 投诉/分账/代付/公告 + 对外 submit/mapi/query/通道回调 + 商城回写。
 * 内存假 Prisma 不模拟 RLS，平台表隔离由迁移静态断言与真实 PG
 * 回归覆盖；此处验证路由、签名、状态机与账务逻辑。
 */

const ADMIN_TOKEN = "epay-admin-token-0123456789abcdef";
const USER_TOKEN = "epay-user-token-0123456789abcdef0";

const baseConfig: ApiConfig = {
  nodeEnv: "test",
  host: "127.0.0.1",
  port: 4000,
  databaseUrl: "postgresql://llx:password@localhost:5432/llx_store",
  ...testSecretFields(),
  corsOrigins: ["http://localhost:3000"],
  allowDevTenantHeader: true,
  exposeDevAuthTokens: false,
  sessionTtlDays: 30,
  cookieSecure: false,
  trustProxy: false,
  logLevel: "silent",
  emailMock: true,
  smtpPort: 587,
  smtpSecure: false,
  publicStorefrontUrl: "http://localhost:3300",
  requireAdminMfa: false,
  webauthnRpId: "localhost",
  webauthnRpName: "LLX Store",
  webauthnOrigin: "http://localhost:3300",
  storageMock: true,
  s3Region: "auto",
  s3ForcePathStyle: false,
  localStorageDir: "./storage-test",
  publicApiUrl: "http://localhost:4000",
  domainSystemSuffix: "example.com",
};

const openApps: Array<Awaited<ReturnType<typeof buildApp>>> = [];
afterEach(async () => {
  while (openApps.length) await openApps.pop()?.close();
});

async function harness() {
  const fake: FakePrisma = createFakePrisma();
  fake.seed("user", [
    { id: "user-admin", email: "admin@example.com", passwordHash: null, displayName: "总部", status: "ACTIVE", emailVerifiedAt: new Date(), mfaEnabled: false },
    { id: "user-plain", email: "plain@example.com", passwordHash: null, displayName: "普通", status: "ACTIVE", emailVerifiedAt: new Date(), mfaEnabled: false },
  ]);
  fake.seed("session", [
    { id: "s-admin", userId: "user-admin", tokenHash: hashToken(ADMIN_TOKEN), expiresAt: new Date(Date.now() + 86_400_000), revokedAt: null, lastSeenAt: new Date() },
    { id: "s-user", userId: "user-plain", tokenHash: hashToken(USER_TOKEN), expiresAt: new Date(Date.now() + 86_400_000), revokedAt: null, lastSeenAt: new Date() },
  ]);
  fake.seed("platformAdmin", [
    { id: "pa-1", userId: "user-admin", role: "SUPER_ADMIN", status: "ACTIVE" },
  ]);
  fake.seed("tenant", [
    { id: "tenant-1", slug: "shop-a", name: "店铺A", mode: "INDEPENDENT", status: "ACTIVE", defaultCurrency: "CNY", timezone: "Asia/Shanghai", parentTenantId: null, hierarchyPath: "/tenant-1/", depth: 0 },
  ]);
  fake.seed("order", [
    {
      id: "mall-order-1", tenantId: "tenant-1", orderNo: "LLX-MALL-1", email: "buyer@example.com",
      status: "PENDING_PAYMENT", totalMinor: 2000, currency: "CNY", userId: null, tenantCustomerId: null,
      accessTokenHash: hashToken("mall-order-access-token-0123456789"),
      idempotencyKey: "mall-key-1", requestHash: "hash-1",
      expiresAt: new Date(Date.now() + 30 * 60_000), pointsEarned: 0, pointsUsed: 0,
    },
  ]);
  const notifyUrls: string[] = [];
  const app = await buildApp({
    config: baseConfig,
    prisma: fake.prisma,
    platformPrisma: fake.prisma,
    epayOutbound: {
      request: async (input) => {
        notifyUrls.push(input.url);
        return { status: 200, headers: {}, body: "success" };
      },
    },
  });
  openApps.push(app);
  const admin = { authorization: `Bearer ${ADMIN_TOKEN}` };
  const call = async (method: string, url: string, payload?: unknown, headers: Record<string, string> = admin) => {
    const res = await app.inject({ method: method as never, url, payload: payload as never, headers });
    let body: any = null;
    try { body = res.body ? JSON.parse(res.body) : null; } catch { body = null; }
    return { status: res.statusCode, body, raw: res.body };
  };
  return { fake, app, admin, call, notifyUrls };
}

function signed(params: Record<string, string>, key: string) {
  return { ...params, sign: epaySign(params, key), sign_type: "MD5" };
}

describe("易支付签名与金额工具", () => {
  it("MD5 签名排序/排除空值/验签，金额元分互转，费率与轮询", () => {
    const params = { pid: "1000", money: "10.00", out_trade_no: "A1", param: "" };
    const sign = epaySign(params, "secret-key");
    expect(verifyEpaySign({ ...params, sign, sign_type: "MD5" }, "secret-key")).toBe(true);
    expect(verifyEpaySign({ ...params, sign, money: "9.00" }, "secret-key")).toBe(false);
    expect(parseMoneyToMinor("10")).toBe(1000);
    expect(parseMoneyToMinor("10.5")).toBe(1050);
    expect(parseMoneyToMinor("10.005")).toBeNull();
    expect(parseMoneyToMinor("-1")).toBeNull();
    expect(formatMoney(1050)).toBe("10.50");
    expect(epayFeeMinor(1000, 200)).toBe(20);
    expect(pickWeightedChannel([{ weight: 0, id: "a" }, { weight: 1, id: "b" }], () => 0.5)?.id).toBe("b");
  });

  it("迁移静态守卫：平台表 FORCE RLS、llx_app 零授权、配置表才可删", () => {
    const root = join(process.cwd(), "..", "..");
    const migration = readFileSync(
      join(root, "apps/api/prisma/migrations/20261227080000_epay_system/migration.sql"),
      "utf8",
    );
    for (const table of ["EpayMerchant", "EpayChannel", "EpayOrder", "EpaySettle", "EpayCallbackLog", "EpayBlacklist", "EpayReceivingCode", "EpaySplitRecord", "EpayTransfer", "EpayAnnouncement"]) {
      expect(migration).toContain(`'${table}'`);
    }
    expect(migration).toContain("FORCE ROW LEVEL SECURITY");
    expect(migration).toContain("TO llx_platform USING (true) WITH CHECK (true)");
    expect(migration).toContain("REVOKE ALL PRIVILEGES ON TABLE %I FROM llx_app");
    expect(migration).toContain("EpayMerchant_mall_internal_unique");
    const schema = readFileSync(join(root, "apps/api/prisma/schema.prisma"), "utf8");
    const merchantBlock = schema.match(/^model EpayMerchant \{([\s\S]*?)^\}/m)?.[1] ?? "";
    expect(merchantBlock).toContain("encryptedKey");
    expect(merchantBlock).not.toMatch(/^\s+key\s+String/m);
  });
});

describe("易支付全流程", () => {
  it("分组费率+收款码+mapi下单+通道回调入账+商户通知+查单幂等", async () => {
    const { call, notifyUrls, fake } = await harness();
    const group = await call("POST", "/v1/platform/epay/groups", { name: "默认组", feeBps: 200 });
    expect(group.status).toBe(201);
    const channel = await call("POST", "/v1/platform/epay/channels", {
      code: "ali-qr", name: "支付宝码支付", type: "ALIPAY", mode: "QR_MANUAL",
      enabled: true, weight: 1, feeBps: 100,
      qrCodeUrl: "https://example.com/qr.png", accountName: "收款账户",
      config: { notifyKey: "channel-notify-key-0123456789" },
    });
    expect(channel.status).toBe(201);
    expect(channel.body.item.encryptedConfig).toBeUndefined();
    expect(channel.body.item.configKeys).toEqual(["notifyKey"]);
    expect(channel.body.item.manualConfirm).toBe(true);
    const code = await call("POST", "/v1/platform/epay/receiving-codes", {
      channelId: channel.body.item.id, name: "码1",
      qrCodeUrl: "https://example.com/qr1.png", accountName: "账户一", weight: 1,
    });
    expect(code.status).toBe(201);

    const merchantRes = await call("POST", "/v1/platform/epay/merchants", {
      name: "商户甲", groupId: group.body.item.id,
    });
    expect(merchantRes.status).toBe(201);
    const { pid } = merchantRes.body.item;
    const key = merchantRes.body.key as string;
    expect(pid).toBe(1000);
    expect(key).toHaveLength(32);
    const list = await call("GET", "/v1/platform/epay/merchants");
    expect(JSON.stringify(list.body)).not.toContain("encryptedKey");
    expect(JSON.stringify(list.body)).not.toContain(key);

    // 非总部用户无权访问管理端。
    const forbidden = await call("GET", "/v1/platform/epay/merchants", undefined, {
      authorization: `Bearer ${USER_TOKEN}`,
    });
    expect(forbidden.status).toBe(403);

    const orderParams = {
      pid: String(pid), type: "alipay", out_trade_no: "OUT-1", name: "测试商品",
      money: "10.00", notify_url: "https://merchant.example.com/notify",
      return_url: "https://merchant.example.com/return",
    };
    const bad = await call("POST", "/epay/mapi.php", { ...orderParams, sign: "0".repeat(32), sign_type: "MD5" }, {});
    expect(bad.body.code).toBe(-1);
    const created = await call("POST", "/epay/mapi.php", signed(orderParams, key), {});
    expect(created.body.code).toBe(1);
    expect(created.body.manual_confirm).toBe(true);
    expect(created.body.qrcode).toBe("https://example.com/qr1.png");
    const tradeNo = created.body.trade_no as string;
    const dup = await call("POST", "/epay/mapi.php", signed(orderParams, key), {});
    expect(dup.body.trade_no).toBe(tradeNo);

    const orders = await call("GET", "/v1/platform/epay/orders");
    expect(orders.body.items[0].feeMinor).toBe(20); // 分组费率 2% 优先于通道 1%
    expect(orders.body.items[0].netMinor).toBe(980);
    expect(orders.body.items[0].receivingCodeId).toBe(code.body.item.id);

    const query0 = await call("GET", `/epay/api.php?act=order&pid=${pid}&key=${key}&out_trade_no=OUT-1`, undefined, {});
    expect(query0.body.status).toBe(0);

    const notifyParams = {
      trade_no: tradeNo, out_trade_no: "OUT-1", money: "10.00",
      trade_status: "TRADE_SUCCESS", api_trade_no: "ALI-123",
    };
    const badNotify = await call("POST", `/epay/notify/${channel.body.item.id}`, { ...notifyParams, sign: "0".repeat(32) }, {});
    expect(badNotify.status).toBe(401);
    const notify = await call(
      "POST",
      `/epay/notify/${channel.body.item.id}`,
      signed(notifyParams, "channel-notify-key-0123456789"),
      {},
    );
    expect(notify.raw).toBe("success");
    expect(notifyUrls).toHaveLength(1);
    const notifyQuery = Object.fromEntries(new URL(notifyUrls[0]).searchParams);
    expect(verifyEpaySign(notifyQuery, key)).toBe(true);
    expect(notifyQuery.trade_status).toBe("TRADE_SUCCESS");

    // 重复回调幂等：余额只入账一次，商户通知不重发。
    const again = await call(
      "POST",
      `/epay/notify/${channel.body.item.id}`,
      signed(notifyParams, "channel-notify-key-0123456789"),
      {},
    );
    expect(again.raw).toBe("success");
    expect(notifyUrls).toHaveLength(1);
    const merchants = await call("GET", "/v1/platform/epay/merchants");
    expect(merchants.body.items[0].balanceMinor).toBe(980);
    const query1 = await call("GET", `/epay/api.php?act=order&pid=${pid}&key=${key}&out_trade_no=OUT-1`, undefined, {});
    expect(query1.body.status).toBe(1);
    expect(fake.tables.epayCallbackLog.length).toBeGreaterThanOrEqual(3);

    // 结算：冻结 -> 审核 -> 打款扣减。
    const merchantId = merchants.body.items[0].id;
    const settle = await call("POST", "/v1/platform/epay/settles", { merchantId, amountMinor: 500 });
    expect(settle.status).toBe(201);
    await call("POST", `/v1/platform/epay/settles/${settle.body.item.id}/approve`, {});
    const settlePaid = await call("POST", `/v1/platform/epay/settles/${settle.body.item.id}/mark-paid`, {});
    expect(settlePaid.body.item.status).toBe("PAID");

    // 代付：金额+手续费冻结，打款后扣减。
    const transfer = await call("POST", "/v1/platform/epay/transfers", {
      merchantId, amountMinor: 100, feeMinor: 10, account: "6222000011112222",
    });
    expect(transfer.status).toBe(201);
    expect(transfer.body.item.accountMasked).toContain("2222");
    expect(JSON.stringify(transfer.body)).not.toContain("6222000011112222");
    await call("POST", `/v1/platform/epay/transfers/${transfer.body.item.id}/approve`, {});
    await call("POST", `/v1/platform/epay/transfers/${transfer.body.item.id}/mark-paid`, {});

    // 分账给邀请码注册的商户，执行幂等。
    const invite = await call("POST", "/v1/platform/epay/invite-codes", { maxUses: 1 });
    const registered = await call("POST", "/v1/epay/register", {
      inviteCode: invite.body.item.code, name: "商户乙",
    }, {});
    expect(registered.status).toBe(201);
    const reused = await call("POST", "/v1/epay/register", {
      inviteCode: invite.body.item.code, name: "商户丙",
    }, {});
    expect(reused.status).toBe(403);
    const orderId = orders.body.items[0].id;
    const split = await call("POST", `/v1/platform/epay/orders/${orderId}/splits`, {
      receiverPid: registered.body.pid, amountMinor: 200,
    });
    expect(split.status).toBe(201);
    await call("POST", `/v1/platform/epay/splits/${split.body.item.id}/execute`, {});
    await call("POST", `/v1/platform/epay/splits/${split.body.item.id}/execute`, {});
    const after = await call("GET", "/v1/platform/epay/merchants?pageSize=50");
    const byPid = Object.fromEntries(after.body.items.map((m: never) => [(m as { pid: number }).pid, m]));
    expect(byPid[pid].balanceMinor).toBe(980 - 500 - 110 - 200);
    expect(byPid[pid].frozenMinor).toBe(0);
    expect(byPid[registered.body.pid].balanceMinor).toBe(200);

    // 投诉与公告。
    const complaint = await call("POST", "/v1/epay/complaints", {
      trade_no: tradeNo, out_trade_no: "OUT-1", contact: "buyer@example.com", content: "未收到货",
    }, {});
    expect(complaint.status).toBe(201);
    const handled = await call("PATCH", `/v1/platform/epay/complaints/${complaint.body.id}`, {
      status: "RESOLVED", reply: "已处理",
    });
    expect(handled.body.item.status).toBe("RESOLVED");
    await call("POST", "/v1/platform/epay/announcements", { title: "维护公告", content: "今晚维护", pinned: true });
    const announcements = await call("GET", "/v1/epay/announcements", undefined, {});
    expect(announcements.body.items[0].title).toBe("维护公告");

    const stats = await call("GET", "/v1/platform/epay/stats");
    expect(stats.body.paid.moneyMinor).toBe(1000);
    expect(stats.body.paid.feeMinor).toBe(20);
  });

  it("黑名单与域名白名单拦截下单，上游通道明确拒绝", async () => {
    const { call } = await harness();
    await call("POST", "/v1/platform/epay/channels", {
      code: "ali-qr", name: "支付宝码支付", type: "ALIPAY", mode: "QR_MANUAL", enabled: true,
    });
    await call("POST", "/v1/platform/epay/channels", {
      code: "wx-up", name: "微信上游", type: "WXPAY", mode: "UPSTREAM", enabled: true,
      config: { appId: "wx-test" },
    });
    const merchantRes = await call("POST", "/v1/platform/epay/merchants", { name: "商户甲" });
    const { pid, id: merchantId } = merchantRes.body.item;
    const key = merchantRes.body.key as string;
    const base = {
      pid: String(pid), type: "alipay", name: "商品", money: "1.00",
      notify_url: "https://merchant.example.com/notify",
    };
    const upstream = await call("POST", "/epay/mapi.php", signed({ ...base, type: "wxpay", out_trade_no: "WX-1" }, key), {});
    expect(upstream.status).toBe(501);
    expect(upstream.body.msg).toContain("真实联调未完成");

    const blacklist = await call("POST", "/v1/platform/epay/blacklist", {
      type: "IP", value: "127.0.0.1", reason: "测试拦截",
    });
    const blocked = await call("POST", "/epay/mapi.php", signed({ ...base, out_trade_no: "BL-1" }, key), {});
    expect(blocked.body.code).toBe(-1);
    expect(blocked.body.msg).toContain("黑名单");
    await call("DELETE", `/v1/platform/epay/blacklist/${blacklist.body.item.id}`);

    await call("POST", "/v1/platform/epay/domain-whitelists", {
      merchantId, domain: "example.com", type: "ALL",
    });
    const evil = await call("POST", "/epay/mapi.php", signed({
      ...base, out_trade_no: "WL-1", notify_url: "https://evil.test/notify",
    }, key), {});
    expect(evil.body.code).toBe(-1);
    expect(evil.body.msg).toContain("白名单");
    const ok = await call("POST", "/epay/mapi.php", signed({ ...base, out_trade_no: "WL-2" }, key), {});
    expect(ok.body.code).toBe(1);
  });

  it("商城订单经内置商户下单，人工确认后回写已支付", async () => {
    const { call, fake } = await harness();
    await call("POST", "/v1/platform/epay/channels", {
      code: "ali-qr", name: "支付宝码支付", type: "ALIPAY", mode: "QR_MANUAL", enabled: true,
      qrCodeUrl: "https://example.com/qr.png", accountName: "示例商城",
    });
    const noMerchant = await call(
      "POST",
      "/v1/orders/LLX-MALL-1/epay-payments",
      { type: "alipay", accessToken: "mall-order-access-token-0123456789" },
      { "x-tenant-slug": "shop-a", "idempotency-key": "mall-epay-key-0001" },
    );
    expect(noMerchant.status).toBe(409);
    await call("POST", "/v1/platform/epay/merchants", { name: "商城内置", isMallInternal: true });
    const created = await call(
      "POST",
      "/v1/orders/LLX-MALL-1/epay-payments",
      { type: "alipay", accessToken: "mall-order-access-token-0123456789" },
      { "x-tenant-slug": "shop-a", "idempotency-key": "mall-epay-key-0001" },
    );
    expect(created.status).toBe(201);
    expect(created.body.manualConfirm).toBe(true);
    expect(created.body.moneyMinor).toBe(2000);
    const dup = await call(
      "POST",
      "/v1/orders/LLX-MALL-1/epay-payments",
      { type: "alipay", accessToken: "mall-order-access-token-0123456789" },
      { "x-tenant-slug": "shop-a", "idempotency-key": "mall-epay-key-0001" },
    );
    expect(dup.body.tradeNo).toBe(created.body.tradeNo);

    const orders = await call("GET", "/v1/platform/epay/orders?source=MALL");
    const confirmed = await call("POST", `/v1/platform/epay/orders/${orders.body.items[0].id}/confirm`, {});
    expect(confirmed.body.item.status).toBe("PAID");
    expect(confirmed.body.mallSyncError).toBeUndefined();
    const mallOrder = fake.tables.order.find((row) => row.id === "mall-order-1");
    expect(mallOrder?.status).toBe("PAID");
    expect(mallOrder?.paidAt).toBeTruthy();
    const payment = fake.tables.payment.find((row) => row.provider === "epay");
    expect(payment?.status).toBe("PAID");
    // 重复确认幂等。
    const again = await call("POST", `/v1/platform/epay/orders/${orders.body.items[0].id}/confirm`, {});
    expect(again.body.duplicate).toBe(true);
  });

  it("submit 返回付款页 HTML 并标注人工确认", async () => {
    const { call, app } = await harness();
    await call("POST", "/v1/platform/epay/channels", {
      code: "qq-qr", name: "QQ码支付", type: "QQPAY", mode: "QR_MANUAL", enabled: true,
      qrCodeUrl: "https://example.com/qq.png", accountName: "收款账户",
    });
    const merchantRes = await call("POST", "/v1/platform/epay/merchants", { name: "商户甲" });
    const params = signed({
      pid: String(merchantRes.body.item.pid), type: "qqpay", out_trade_no: "QQ-1",
      name: "商品", money: "2.00", notify_url: "https://merchant.example.com/notify",
    }, merchantRes.body.key);
    const res = await app.inject({
      method: "GET",
      url: `/epay/submit.php?${new URLSearchParams(params).toString()}`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("人工核对");
    expect(res.body).toContain("2.00 元");
  });
});
