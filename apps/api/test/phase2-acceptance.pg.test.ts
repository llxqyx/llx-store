import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { hashToken } from "../src/auth.js";
import type { ApiConfig } from "../src/config.js";
import { createPrismaClient } from "../src/db.js";
import { signQrCallback, type QrCallbackPayload } from "../src/qr-payment-service.js";
import { testSecretFields } from "./helpers/test-config.js";

/**
 * 第二阶段业务验收（真实 API + 真实 PostgreSQL，隔离环境专用）。
 *
 * 与既有假 Prisma 测试的分工：假库测试守路由/状态机口径；本文件在
 * 真实 PostgreSQL（db-init 角色 + 全量迁移 + RLS）上以真实 HTTP
 * 请求验证五角色矩阵、客户申请分站全流程、只读财务写拦截与扫码
 * 支付并发端到端，补假库无法证明的锁/唯一约束/RLS/角色授权证据。
 *
 * 运行前提（缺一即整组跳过，常规 `npm test` 不受影响）：
 *   PHASE2_OWNER_URL    迁移/种子连接（隔离库管理员，仅验收种子与断言）
 *   PHASE2_APP_URL      llx_app 连接（API 租户路径）
 *   PHASE2_PLATFORM_URL llx_platform 连接（API 平台路径）
 * 三者必须指向同一隔离库，严禁指向生产。种子数据带随机后缀，
 * 可在同一隔离库重复运行（数据累积，不清理）。
 */

const OWNER_URL = process.env.PHASE2_OWNER_URL;
const APP_URL = process.env.PHASE2_APP_URL;
const PLATFORM_URL = process.env.PHASE2_PLATFORM_URL;
const enabled = Boolean(OWNER_URL && APP_URL && PLATFORM_URL);
const describePg = enabled ? describe : describe.skip;

const RUN = randomBytes(4).toString("hex");
const SLUG_A = `p2a-${RUN}`;
const SLUG_B = `p2b-${RUN}`;
const ORDER_ACCESS_TOKEN = `p2-order-access-${RUN}-0123456789abcdef`;

type RoleKey = "customer" | "platform" | "owner" | "operator" | "readonly";
const TOKENS: Record<RoleKey | "ownerB" | "applicant", string> = {
  customer: `p2-token-customer-${RUN}-0000000001`,
  platform: `p2-token-platform-${RUN}-0000000001`,
  owner: `p2-token-owner-${RUN}-000000000001`,
  operator: `p2-token-operator-${RUN}-000000001`,
  readonly: `p2-token-readonly-${RUN}-000000001`,
  ownerB: `p2-token-owner-b-${RUN}-00000000001`,
  applicant: `p2-token-applicant-${RUN}-000000001`,
};

interface HttpResult {
  status: number;
  body: Record<string, unknown> & {
    items?: Array<Record<string, unknown>>;
    error?: { code?: string; message?: string };
  };
}

describePg("第二阶段业务验收（真实 API + 隔离 PostgreSQL）", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let baseUrl = "";
  let owner: PrismaClient;
  let storageDir = "";
  const ids: Record<string, string> = {};
  let providerId = "";
  let productId = "";

  async function req(
    method: string,
    path: string,
    options: {
      token?: string;
      slug?: string;
      body?: unknown;
      headers?: Record<string, string>;
    } = {},
  ): Promise<HttpResult> {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
        ...(options.slug ? { "x-tenant-slug": options.slug } : {}),
        ...options.headers,
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const text = await res.text();
    let body: HttpResult["body"] = {};
    try {
      body = JSON.parse(text) as HttpResult["body"];
    } catch {
      body = { raw: text } as HttpResult["body"];
    }
    return { status: res.status, body };
  }

  function expectStatus(res: HttpResult, status: number, label: string) {
    expect(res.status, `${label} -> ${res.status} ${JSON.stringify(res.body).slice(0, 300)}`).toBe(status);
  }

  /** 种子一笔待付订单 + 扫码支付单（owner 连接，仅验收夹具）。 */
  async function seedOrderPayment(
    label: string,
    amountMinor = 1000,
    options: { expiresAt?: Date; userId?: string } = {},
  ) {
    const orderNo = `P2-${RUN}-${label}`.toUpperCase();
    const expiresAt = options.expiresAt ?? new Date(Date.now() + 30 * 60_000);
    const order = await owner.order.create({
      data: {
        tenantId: ids.tenantA,
        userId: options.userId ?? null,
        orderNo,
        email: `buyer-${label}-${RUN}@example.com`,
        status: "PENDING_PAYMENT",
        subtotalMinor: amountMinor,
        totalMinor: amountMinor,
        currency: "CNY",
        accessTokenHash: hashToken(ORDER_ACCESS_TOKEN),
        idempotencyKey: `p2-order-${RUN}-${label}`,
        requestHash: `p2-hash-${RUN}-${label}`,
        expiresAt,
      },
    });
    await owner.orderItem.create({
      data: {
        tenantId: ids.tenantA,
        orderId: order.id,
        productId,
        productSku: `P2-SKU-${RUN}`,
        productName: "验收商品",
        productKind: "PHYSICAL",
        fulfillmentMode: "MANUAL",
        quantity: 1,
        unitPriceMinor: amountMinor,
        lineTotalMinor: amountMinor,
      },
    });
    const payment = await owner.payment.create({
      data: {
        tenantId: ids.tenantA,
        orderId: order.id,
        providerConfigId: providerId,
        provider: "qr-alipay",
        method: "QR_CODE",
        amountMinor,
        currency: "CNY",
        status: "PENDING",
        qrState: "AWAITING_SUBMISSION",
        qrStateVersion: 0,
        idempotencyKey: `p2-pay-${RUN}-${label}`,
        expiresAt,
      },
    });
    return { order, payment, orderNo };
  }

  async function submitProof(orderNo: string, paymentId: string, reference = orderNo) {
    return req("POST", `/v1/orders/${orderNo}/payments/${paymentId}/qr-proof`, {
      slug: SLUG_A,
      body: { accessToken: ORDER_ACCESS_TOKEN, qrReference: reference },
    });
  }

  async function registerDevice(name: string) {
    const res = await req("POST", "/v1/admin/qr-listener-devices", {
      token: TOKENS.owner,
      slug: SLUG_A,
      body: { name, providerConfigId: providerId },
    });
    expectStatus(res, 201, `注册监听设备 ${name}`);
    const device = res.body.device as { id: string; keyId: string };
    return { device, secret: res.body.secret as string };
  }

  let nonceSeq = 0;
  function callback(
    device: { id: string; keyId: string },
    secret: string,
    payload: QrCallbackPayload,
    options: { nonce?: string; timestamp?: string; signature?: string } = {},
  ) {
    const timestamp = options.timestamp ?? String(Math.floor(Date.now() / 1000));
    const nonce = options.nonce ?? `p2-nonce-${RUN}-${++nonceSeq}-abcdefgh`;
    const signature = options.signature ?? signQrCallback(payload, secret, timestamp, nonce);
    return req("POST", "/v1/listener/device/qr-callbacks", {
      slug: SLUG_A,
      body: payload,
      headers: {
        "x-llx-device-id": device.id,
        "x-llx-key-id": device.keyId,
        "x-llx-timestamp": timestamp,
        "x-llx-nonce": nonce,
        "x-llx-signature": signature,
      },
    });
  }

  function payloadFor(
    seeded: { orderNo: string; payment: { id: string } },
    amountMinor: number,
    overrides: Partial<QrCallbackPayload> = {},
  ): QrCallbackPayload {
    return {
      eventId: `p2-evt-${RUN}-${randomBytes(4).toString("hex")}`,
      eventType: "qr_payment.received",
      paymentId: seeded.payment.id,
      orderNo: seeded.orderNo,
      providerTradeId: `p2-trade-${RUN}-${randomBytes(4).toString("hex")}`,
      amountMinor,
      currency: "CNY",
      reference: seeded.orderNo,
      occurredAt: new Date().toISOString(),
      ...overrides,
    };
  }

  async function accounting(orderId: string, paymentId: string) {
    const [order, payment, outboxPaid, paidEvents] = await Promise.all([
      owner.order.findUniqueOrThrow({ where: { id: orderId } }),
      owner.payment.findUniqueOrThrow({ where: { id: paymentId } }),
      owner.outboxEvent.count({ where: { tenantId: ids.tenantA, dedupeKey: `order-paid:${orderId}` } }),
      owner.orderEvent.count({ where: { tenantId: ids.tenantA, orderId, toStatus: "PAID" } }),
    ]);
    return {
      orderStatus: order.status,
      paymentStatus: payment.status,
      qrState: payment.qrState,
      qrStateVersion: payment.qrStateVersion,
      refundedMinor: payment.refundedMinor,
      outboxPaid,
      paidEvents,
    };
  }

  beforeAll(async () => {
    owner = new PrismaClient({ datasources: { db: { url: OWNER_URL } } });
    storageDir = mkdtempSync(join(tmpdir(), "llx-p2-storage-"));

    const userDefs: Array<[string, string]> = [
      ["customer", `customer-${RUN}@example.com`],
      ["platform", `platform-${RUN}@example.com`],
      ["owner", `owner-${RUN}@example.com`],
      ["operator", `operator-${RUN}@example.com`],
      ["readonly", `readonly-${RUN}@example.com`],
      ["ownerB", `owner-b-${RUN}@example.com`],
      ["applicant", `applicant-${RUN}@example.com`],
    ];
    for (const [key, email] of userDefs) {
      const user = await owner.user.create({
        data: { email, displayName: key, status: "ACTIVE", emailVerifiedAt: new Date() },
      });
      ids[`user_${key}`] = user.id;
      await owner.session.create({
        data: {
          userId: user.id,
          tokenHash: hashToken(TOKENS[key as keyof typeof TOKENS]),
          expiresAt: new Date(Date.now() + 86_400_000),
          userAgent: "phase2-acceptance",
        },
      });
    }
    await owner.platformAdmin.create({
      data: { userId: ids.user_platform, role: "SUPER_ADMIN", status: "ACTIVE" },
    });

    const tenantA = await owner.tenant.create({
      data: {
        slug: SLUG_A, name: "验收总店", mode: "INDEPENDENT", status: "ACTIVE",
        inviteCode: `P2INV${RUN}`.toUpperCase().slice(0, 16),
        hierarchyPath: "/", depth: 0,
      },
    });
    await owner.tenant.update({ where: { id: tenantA.id }, data: { hierarchyPath: `/${tenantA.id}/` } });
    const tenantB = await owner.tenant.create({
      data: { slug: SLUG_B, name: "验收他店", mode: "INDEPENDENT", status: "ACTIVE", hierarchyPath: "/", depth: 0 },
    });
    await owner.tenant.update({ where: { id: tenantB.id }, data: { hierarchyPath: `/${tenantB.id}/` } });
    ids.tenantA = tenantA.id;
    ids.tenantB = tenantB.id;
    ids.inviteCode = tenantA.inviteCode!;

    const members: Array<[string, string, string, string]> = [
      [tenantA.id, ids.user_owner, `owner-${RUN}@example.com`, "OWNER"],
      [tenantA.id, ids.user_operator, `operator-${RUN}@example.com`, "OPERATOR"],
      [tenantA.id, ids.user_readonly, `readonly-${RUN}@example.com`, "FINANCE_READONLY"],
      [tenantB.id, ids.user_ownerB, `owner-b-${RUN}@example.com`, "OWNER"],
    ];
    for (const [tenantId, userId, email, role] of members) {
      await owner.tenantMember.create({
        data: { tenantId, userId, email, role: role as never, status: "ACTIVE", acceptedAt: new Date() },
      });
    }
    await owner.tenantCustomer.create({
      data: { tenantId: tenantA.id, userId: ids.user_customer, displayName: "普通客户" },
    });
    // 总店企业版订阅：允许邀请下级分站（申请分站全流程的上级）。
    const plan = await owner.storePlan.upsert({
      where: { code: "enterprise" },
      update: {},
      create: {
        code: "enterprise", name: "企业版", monthlyPriceMinor: 19900, yearlyPriceMinor: 199000,
        priceStatus: "PENDING_CONFIRMATION",
        features: {
          maxProducts: -1, maxMembers: -1, maxChildStores: -1, customDomain: true,
          subStores: true, subtreeStats: true, removeBranding: true, apiAccess: true, prioritySupport: true,
        },
        sortOrder: 3, active: true,
      },
    });
    void plan;
    await owner.storeSubscription.create({
      data: {
        tenantId: tenantA.id, planCode: "enterprise", cycle: "MONTHLY", status: "ACTIVE",
        currentPeriodStart: new Date(), currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
      },
    });
    const provider = await owner.paymentProviderConfig.create({
      data: {
        tenantId: tenantA.id, code: "qr-alipay", name: "支付宝扫码", type: "QR_CODE",
        enabled: true, config: { qrCodeUrl: "https://example.com/qr.png" },
      },
    });
    providerId = provider.id;
    const product = await owner.product.create({
      data: {
        tenantId: tenantA.id, sku: `P2-SKU-${RUN}`, slug: `p2-product-${RUN}`, name: "验收商品",
        kind: "PHYSICAL", fulfillmentMode: "MANUAL", status: "ACTIVE", priceMinor: 1000, stock: 100,
      },
    });
    productId = product.id;

    const config: ApiConfig = {
      nodeEnv: "test",
      host: "127.0.0.1",
      port: 0,
      databaseUrl: APP_URL!,
      platformDatabaseUrl: PLATFORM_URL,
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
      localStorageDir: storageDir,
      publicApiUrl: "http://127.0.0.1:4000",
      domainSystemSuffix: "example.com",
      listenerToken: `p2-listener-${RUN}-0123456789abcdef`,
    };
    app = await buildApp({
      config,
      prisma: createPrismaClient(APP_URL!),
      platformPrisma: createPrismaClient(PLATFORM_URL!),
      checkDatabase: async () => undefined,
      checkRedisConnection: async () => undefined,
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("API 未监听成功");
    baseUrl = `http://127.0.0.1:${address.port}`;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await owner?.$disconnect();
    if (storageDir) rmSync(storageDir, { recursive: true, force: true });
  });

  it("五角色矩阵：普通客户/总部/分站店主/员工/只读财务", async () => {
    // [方法, 路径, 店铺 slug, 期望状态码（customer/platform/owner/operator/readonly）]
    const matrix: Array<[string, string, string | undefined, Record<RoleKey, number>]> = [
      ["GET", "/v1/platform/tenants", undefined,
        { customer: 403, platform: 200, owner: 403, operator: 403, readonly: 403 }],
      ["GET", "/v1/commercial/platform/overview", undefined,
        { customer: 403, platform: 200, owner: 403, operator: 403, readonly: 403 }],
      ["GET", "/v1/commercial/platform/applications", undefined,
        { customer: 403, platform: 200, owner: 403, operator: 403, readonly: 403 }],
      ["GET", "/v1/admin/me", SLUG_A,
        { customer: 403, platform: 200, owner: 200, operator: 200, readonly: 200 }],
      ["GET", "/v1/admin/orders", SLUG_A,
        { customer: 403, platform: 403, owner: 200, operator: 200, readonly: 200 }],
      ["GET", "/v1/admin/products", SLUG_A,
        { customer: 403, platform: 403, owner: 200, operator: 200, readonly: 403 }],
      ["GET", "/v1/admin/members", SLUG_A,
        { customer: 403, platform: 403, owner: 200, operator: 403, readonly: 403 }],
      ["GET", "/v1/admin/qr-payments", SLUG_A,
        { customer: 403, platform: 403, owner: 200, operator: 403, readonly: 200 }],
      ["GET", "/v1/admin/qr-callback-events", SLUG_A,
        { customer: 403, platform: 403, owner: 200, operator: 403, readonly: 200 }],
      ["GET", "/v1/customer/orders", SLUG_A,
        { customer: 200, platform: 200, owner: 200, operator: 200, readonly: 200 }],
      ["GET", "/v1/commercial/my/stores", undefined,
        { customer: 200, platform: 200, owner: 200, operator: 200, readonly: 200 }],
      ["GET", "/v1/commercial/my/applications", undefined,
        { customer: 200, platform: 200, owner: 200, operator: 200, readonly: 200 }],
    ];
    const roles: RoleKey[] = ["customer", "platform", "owner", "operator", "readonly"];
    for (const [method, path, slug, expected] of matrix) {
      for (const role of roles) {
        const res = await req(method, path, { token: TOKENS[role], slug });
        expectStatus(res, expected[role], `矩阵 ${role} ${method} ${path}`);
      }
    }
    // 未登录一律 401。
    for (const path of ["/v1/platform/tenants", "/v1/admin/orders", "/v1/admin/qr-payments"]) {
      const res = await req("GET", path, { slug: SLUG_A });
      expectStatus(res, 401, `未登录 ${path}`);
    }
    // 总部进分站后台：admin/me 可识别总部身份但无店铺成员，业务接口 403（不绕过隔离）。
    const platformMe = await req("GET", "/v1/admin/me", { token: TOKENS.platform, slug: SLUG_A });
    expect(platformMe.body.tenantMember).toBeNull();
    expect((platformMe.body.platformAdmin as { role: string }).role).toBe("SUPER_ADMIN");
    // 只读财务权限集合：仅 orders.read + finance.read。
    const readonlyMe = await req("GET", "/v1/admin/me", { token: TOKENS.readonly, slug: SLUG_A });
    const member = readonlyMe.body.tenantMember as { role: string; permissions: string[] };
    expect(member.role).toBe("FINANCE_READONLY");
    expect(member.permissions.sort()).toEqual(["finance.read", "orders.read"]);
    // 跨店：店主/员工/只读财务进他店后台一律 403；他店店主进本店 403。
    for (const role of ["owner", "operator", "readonly"] as RoleKey[]) {
      const res = await req("GET", "/v1/admin/orders", { token: TOKENS[role], slug: SLUG_B });
      expectStatus(res, 403, `跨店 ${role} -> 他店`);
    }
    const crossB = await req("GET", "/v1/admin/orders", { token: TOKENS.ownerB, slug: SLUG_A });
    expectStatus(crossB, 403, "他店店主 -> 本店");
    // 写矩阵（商品创建）：店主/员工可写，客户/总部/只读财务 403。
    const writeExpected: Record<RoleKey, number> = {
      customer: 403, platform: 403, owner: 201, operator: 201, readonly: 403,
    };
    for (const role of roles) {
      const res = await req("POST", "/v1/admin/products", {
        token: TOKENS[role],
        slug: SLUG_A,
        body: {
          sku: `P2-W-${role}-${RUN}`, slug: `p2-w-${role}-${RUN}`, name: `矩阵商品-${role}`,
          kind: "PHYSICAL", fulfillmentMode: "MANUAL", status: "DRAFT", priceMinor: 100, stock: 1,
        },
      });
      expectStatus(res, writeExpected[role], `写矩阵 ${role} POST /v1/admin/products`);
    }
    const created = await owner.product.count({
      where: { tenantId: ids.tenantA, sku: { in: [`P2-W-owner-${RUN}`, `P2-W-operator-${RUN}`] } },
    });
    expect(created).toBe(2);
  }, 60_000);

  it("客户申请分站全流程：查前缀→申请→幂等回放→总部确认→建店→店主进后台", async () => {
    const prefix = `p2shop${RUN}`.slice(0, 20);
    const availability = await req("GET", `/v1/commercial/prefix-availability?prefix=${prefix}`, {
      token: TOKENS.applicant,
    });
    expectStatus(availability, 200, "前缀可用性");
    expect(availability.body.available).toBe(true);

    const applyBody = {
      storeName: "验收分站",
      prefix,
      intro: "第二阶段验收分站",
      planCode: "basic",
      billingCycle: "MONTHLY",
      inviteCode: ids.inviteCode,
      idempotencyKey: `p2-apply-${RUN}-0001`,
    };
    const applied = await req("POST", "/v1/commercial/applications", {
      token: TOKENS.applicant, body: applyBody,
    });
    expectStatus(applied, 201, "客户提交申请");
    const application = applied.body.application as { id: string; status: string; hostname: string };
    const subOrder = applied.body.order as { id: string; status: string; amountMinor: number };
    expect(application.status).toBe("PENDING_PAYMENT");
    expect(application.hostname).toBe(`${prefix}.example.com`);
    expect(subOrder.status).toBe("PENDING");
    expect(subOrder.amountMinor).toBeGreaterThan(0);

    // 同幂等键同内容回放，不重复建申请/订单。
    const replay = await req("POST", "/v1/commercial/applications", {
      token: TOKENS.applicant, body: applyBody,
    });
    expectStatus(replay, 200, "申请幂等回放");
    expect(replay.body.replayed).toBe(true);
    expect((replay.body.application as { id: string }).id).toBe(application.id);
    // 同幂等键不同内容冲突。
    const conflictRes = await req("POST", "/v1/commercial/applications", {
      token: TOKENS.applicant, body: { ...applyBody, storeName: "改名冲突" },
    });
    expectStatus(conflictRes, 409, "申请幂等键内容冲突");
    // 他人抢同一前缀冲突，且不泄露占用者。
    const snatch = await req("POST", "/v1/commercial/applications", {
      token: TOKENS.customer,
      body: { ...applyBody, idempotencyKey: `p2-apply-${RUN}-0002` },
    });
    expectStatus(snatch, 409, "他人抢占已预留前缀");
    expect(JSON.stringify(snatch.body)).not.toContain(`applicant-${RUN}@example.com`);

    // 客户本人可查申请；他人列表看不到；非总部不能确认收款。
    const mine = await req("GET", "/v1/commercial/my/applications", { token: TOKENS.applicant });
    expect((mine.body.applications as Array<{ id: string }>).some((a) => a.id === application.id)).toBe(true);
    const others = await req("GET", "/v1/commercial/my/applications", { token: TOKENS.customer });
    expect((others.body.applications as Array<{ id: string }>).some((a) => a.id === application.id)).toBe(false);
    for (const role of ["applicant", "owner", "readonly"] as const) {
      const res = await req(
        "POST", `/v1/commercial/platform/subscription-orders/${subOrder.id}/confirm-payment`,
        { token: TOKENS[role], body: { provider: "MANUAL" } },
      );
      expectStatus(res, 403, `非总部确认收款 ${role}`);
    }

    // 总部并发双确认：只建一店、一订阅、一域名、一店主成员。
    const confirms = await Promise.all([
      req("POST", `/v1/commercial/platform/subscription-orders/${subOrder.id}/confirm-payment`,
        { token: TOKENS.platform, body: { provider: "MANUAL", providerTradeId: `p2-sub-${RUN}` } }),
      req("POST", `/v1/commercial/platform/subscription-orders/${subOrder.id}/confirm-payment`,
        { token: TOKENS.platform, body: { provider: "MANUAL", providerTradeId: `p2-sub-${RUN}` } }),
    ]);
    for (const res of confirms) expectStatus(res, 200, "总部确认收款（并发）");
    const tenantIds = confirms.map((r) => r.body.tenantId as string);
    expect(tenantIds[0]).toBeTruthy();
    expect(tenantIds[1]).toBe(tenantIds[0]);
    expect(confirms.filter((r) => r.body.alreadyConfirmed === true)).toHaveLength(1);

    const newTenant = await owner.tenant.findUniqueOrThrow({ where: { id: tenantIds[0] } });
    expect(newTenant.slug).toBe(prefix);
    expect(newTenant.parentTenantId).toBe(ids.tenantA);
    expect(newTenant.status).toBe("ACTIVE");
    const [memberCount, domainCount, subCount, appRow] = await Promise.all([
      owner.tenantMember.count({ where: { tenantId: newTenant.id, userId: ids.user_applicant, role: "OWNER", status: "ACTIVE" } }),
      owner.tenantDomain.count({ where: { tenantId: newTenant.id, hostname: `${prefix}.example.com`, isPrimary: true } }),
      owner.storeSubscription.count({ where: { tenantId: newTenant.id, status: "ACTIVE" } }),
      owner.storeApplication.findUniqueOrThrow({ where: { id: application.id } }),
    ]);
    expect(memberCount).toBe(1);
    expect(domainCount).toBe(1);
    expect(subCount).toBe(1);
    expect(appRow.status).toBe("APPROVED");
    expect(appRow.createdTenantId).toBe(newTenant.id);

    // 新店主以分站店主身份进自己后台；上级店主不能进下级后台（只读统计另行）。
    const newOwnerMe = await req("GET", "/v1/admin/me", { token: TOKENS.applicant, slug: prefix });
    expectStatus(newOwnerMe, 200, "新店主进分站后台");
    expect((newOwnerMe.body.tenantMember as { role: string }).role).toBe("OWNER");
    const parentIntoChild = await req("GET", "/v1/admin/orders", { token: TOKENS.owner, slug: prefix });
    expectStatus(parentIntoChild, 403, "上级店主不能进下级后台");
    const myStores = await req("GET", "/v1/commercial/my/stores", { token: TOKENS.applicant });
    expectStatus(myStores, 200, "新店主我的店铺");
    expect(JSON.stringify(myStores.body)).toContain(prefix);

    // 取消路径：新申请取消后前缀释放、订单取消、他人可重新申请同一前缀。
    const prefix2 = `p2cancel${RUN}`.slice(0, 20);
    const applied2 = await req("POST", "/v1/commercial/applications", {
      token: TOKENS.applicant,
      body: {
        storeName: "待取消分站", prefix: prefix2, planCode: "basic", billingCycle: "MONTHLY",
        idempotencyKey: `p2-apply-${RUN}-0003`,
      },
    });
    expectStatus(applied2, 201, "第二份申请");
    const app2 = applied2.body.application as { id: string };
    const order2 = applied2.body.order as { id: string };
    // 他人取消本人申请：404 不泄露。
    const otherCancel = await req("POST", `/v1/commercial/my/applications/${app2.id}/cancel`, {
      token: TOKENS.customer, body: {},
    });
    expectStatus(otherCancel, 404, "他人取消申请");
    const cancelled = await req("POST", `/v1/commercial/my/applications/${app2.id}/cancel`, {
      token: TOKENS.applicant, body: {},
    });
    expectStatus(cancelled, 200, "本人取消申请");
    expect((cancelled.body.application as { status: string }).status).toBe("CANCELLED");
    const order2Row = await owner.platformSubscriptionOrder.findUniqueOrThrow({ where: { id: order2.id } });
    expect(order2Row.status).toBe("CANCELLED");
    const reapplied = await req("POST", "/v1/commercial/applications", {
      token: TOKENS.customer,
      body: {
        storeName: "释放后重申", prefix: prefix2, planCode: "basic", billingCycle: "MONTHLY",
        idempotencyKey: `p2-apply-${RUN}-0004`,
      },
    });
    expectStatus(reapplied, 201, "取消释放后他人重申同一前缀");
  }, 60_000);

  it("只读财务：可看列表/详情/回调，全部写操作 403 且状态不变", async () => {
    const submitted = await seedOrderPayment("ro-submitted", 1000);
    expectStatus(await submitProof(submitted.orderNo, submitted.payment.id), 200, "客户提交凭证");
    const confirmedSeed = await seedOrderPayment("ro-confirmed", 1000);
    expectStatus(await submitProof(confirmedSeed.orderNo, confirmedSeed.payment.id), 200, "客户提交凭证2");
    const approve = await req("POST", `/v1/admin/qr-payments/${confirmedSeed.payment.id}/review`, {
      token: TOKENS.owner, slug: SLUG_A, body: { action: "APPROVE" },
    });
    expectStatus(approve, 200, "店主确认入账（只读对照组）");
    const rejectedSeed = await seedOrderPayment("ro-rejected", 1000);
    expectStatus(await submitProof(rejectedSeed.orderNo, rejectedSeed.payment.id), 200, "客户提交凭证3");
    expectStatus(await req("POST", `/v1/admin/qr-payments/${rejectedSeed.payment.id}/review`, {
      token: TOKENS.owner, slug: SLUG_A, body: { action: "REJECT" },
    }), 200, "店主拒绝（只读对照组）");

    // 可看：列表 allowedActions 恒空、详情、回调事件。
    const list = await req("GET", "/v1/admin/qr-payments", { token: TOKENS.readonly, slug: SLUG_A });
    expectStatus(list, 200, "只读财务看支付列表");
    expect(list.body.canManageFinance).toBe(false);
    for (const item of list.body.items ?? []) expect(item.allowedActions).toEqual([]);
    const detail = await req("GET", `/v1/admin/qr-payments/${submitted.payment.id}`, {
      token: TOKENS.readonly, slug: SLUG_A,
    });
    expectStatus(detail, 200, "只读财务看支付详情");
    expect((detail.body.payment as { allowedActions: unknown[] }).allowedActions).toEqual([]);
    const callbacks = await req("GET", "/v1/admin/qr-callback-events", {
      token: TOKENS.readonly, slug: SLUG_A,
    });
    expectStatus(callbacks, 200, "只读财务看回调事件");

    const before = await Promise.all([
      accounting(submitted.order.id, submitted.payment.id),
      accounting(confirmedSeed.order.id, confirmedSeed.payment.id),
      accounting(rejectedSeed.order.id, rejectedSeed.payment.id),
      owner.qrListenerDevice.count({ where: { tenantId: ids.tenantA } }),
      owner.refund.count({ where: { tenantId: ids.tenantA } }),
    ]);

    const writes: Array<[string, string, unknown, Record<string, string>?]> = [
      ["POST", `/v1/admin/qr-payments/${submitted.payment.id}/review`, { action: "APPROVE" }],
      ["POST", `/v1/admin/qr-payments/${submitted.payment.id}/review`, { action: "REJECT" }],
      ["POST", `/v1/admin/qr-payments/${submitted.payment.id}/review`, { action: "MARK_REVIEW" }],
      ["POST", `/v1/admin/qr-payments/${rejectedSeed.payment.id}/review`, { action: "REOPEN" }],
      ["POST", `/v1/admin/payments/${confirmedSeed.payment.id}/refund`,
        { reason: "只读财务不应能退款" }, { "idempotency-key": `p2-ro-refund-${RUN}` }],
      ["POST", "/v1/admin/qr-listener-devices", { name: "只读设备", providerConfigId: providerId }],
      ["POST", "/v1/admin/payment-providers",
        { code: `p2-ro-${RUN}`, name: "只读网关", type: "QR_CODE", enabled: true }],
      ["PATCH", `/v1/admin/orders/${submitted.order.id}/status`, { status: "CANCELLED" }],
      ["POST", "/v1/admin/members", { email: `ro-invite-${RUN}@example.com`, role: "OPERATOR" }],
      ["POST", "/v1/admin/products", {
        sku: `P2-RO-${RUN}`, slug: `p2-ro-${RUN}`, name: "只读商品",
        kind: "PHYSICAL", fulfillmentMode: "MANUAL", priceMinor: 100,
      }],
    ];
    for (const [method, path, body, headers] of writes) {
      const res = await req(method, path, { token: TOKENS.readonly, slug: SLUG_A, body, headers });
      expectStatus(res, 403, `只读财务写拦截 ${method} ${path}`);
    }
    // 设备轮换/撤销同样拦截（用店主先注册一台）。
    const { device } = await registerDevice("只读对照设备");
    for (const action of ["rotate", "revoke"]) {
      const res = await req("POST", `/v1/admin/qr-listener-devices/${device.id}/${action}`, {
        token: TOKENS.readonly, slug: SLUG_A, body: {},
      });
      expectStatus(res, 403, `只读财务设备${action}`);
    }
    const deviceRow = await owner.qrListenerDevice.findUniqueOrThrow({ where: { id: device.id } });
    expect(deviceRow.status).toBe("ACTIVE");

    const after = await Promise.all([
      accounting(submitted.order.id, submitted.payment.id),
      accounting(confirmedSeed.order.id, confirmedSeed.payment.id),
      accounting(rejectedSeed.order.id, rejectedSeed.payment.id),
      owner.qrListenerDevice.count({ where: { tenantId: ids.tenantA } }),
      owner.refund.count({ where: { tenantId: ids.tenantA } }),
    ]);
    // 设备数因对照组注册 +1，其余状态逐项不变。
    expect(after[0]).toEqual(before[0]);
    expect(after[1]).toEqual(before[1]);
    expect(after[2]).toEqual(before[2]);
    expect(after[3]).toBe((before[3] as number) + 1);
    expect(after[4]).toBe(before[4]);
  }, 60_000);

  it("支付并发：重复回调/多设备同流水/管理员与设备并发只入账一次", async () => {
    // 1) 同一事件 6 路并发（同 eventId、新 nonce）+ 精确重放。
    const a = await seedOrderPayment("cc-dup", 1000);
    expectStatus(await submitProof(a.orderNo, a.payment.id), 200, "提交凭证 cc-dup");
    const devA = await registerDevice("并发设备A");
    const payloadA = payloadFor(a, 1000);
    const resultsA = await Promise.all(
      Array.from({ length: 6 }, () => callback(devA.device, devA.secret, payloadA)),
    );
    for (const res of resultsA) expectStatus(res, 200, "并发同事件回调");
    expect(resultsA.filter((r) => r.body.outcome === "CONFIRMED" && r.body.duplicate === false)).toHaveLength(1);
    expect(resultsA.filter((r) => r.body.duplicate === true)).toHaveLength(5);
    // 入账后订单经履约推进为 PROCESSING；PAID 事件与 outbox 仍只各一次。
    expect(await accounting(a.order.id, a.payment.id)).toMatchObject({
      orderStatus: "PROCESSING", paymentStatus: "PAID", qrState: "CONFIRMED", outboxPaid: 1, paidEvents: 1,
    });
    expect(await owner.qrCallbackEvent.count({
      where: { tenantId: ids.tenantA, deviceId: devA.device.id, eventId: payloadA.eventId },
    })).toBe(1);

    // 2) 多设备：三台设备同渠道流水、不同 eventId 并发，只确认一次。
    const b = await seedOrderPayment("cc-multi", 2000);
    expectStatus(await submitProof(b.orderNo, b.payment.id), 200, "提交凭证 cc-multi");
    const devices = await Promise.all([
      registerDevice("多设备1"), registerDevice("多设备2"), registerDevice("多设备3"),
    ]);
    const tradeId = `p2-trade-multi-${RUN}`;
    const resultsB = await Promise.all(devices.map(({ device, secret }, i) =>
      callback(device, secret, payloadFor(b, 2000, {
        eventId: `p2-evt-multi-${RUN}-${i}`, providerTradeId: tradeId,
      })),
    ));
    const outcomesB = resultsB.map((r) => r.body.outcome).sort();
    expect(outcomesB, JSON.stringify(resultsB.map((r) => [r.status, r.body]))).toEqual(
      ["CONFIRMED", "DUPLICATE", "DUPLICATE"],
    );
    expect(await accounting(b.order.id, b.payment.id)).toMatchObject({
      orderStatus: "PROCESSING", qrState: "CONFIRMED", outboxPaid: 1, paidEvents: 1,
    });

    // 3) 管理员确认与设备回调并发：无论谁赢，只入账一次。
    const c = await seedOrderPayment("cc-admin-device", 3000);
    expectStatus(await submitProof(c.orderNo, c.payment.id), 200, "提交凭证 cc-admin-device");
    const devC = await registerDevice("管理员并发设备");
    const payloadC = payloadFor(c, 3000);
    const resultsC = await Promise.all([
      callback(devC.device, devC.secret, payloadC),
      callback(devC.device, devC.secret, payloadFor(c, 3000)),
      req("POST", `/v1/admin/qr-payments/${c.payment.id}/review`, {
        token: TOKENS.owner, slug: SLUG_A, body: { action: "APPROVE" },
      }),
      req("POST", `/v1/admin/qr-payments/${c.payment.id}/review`, {
        token: TOKENS.owner, slug: SLUG_A, body: { action: "APPROVE" },
      }),
    ]);
    for (const res of resultsC) expect([200, 409]).toContain(res.status);
    expect(await accounting(c.order.id, c.payment.id)).toMatchObject({
      orderStatus: "PROCESSING", paymentStatus: "PAID", qrState: "CONFIRMED", outboxPaid: 1, paidEvents: 1,
    });

    // 4) 管理员 5 路并发重复确认：1 成功 4 冲突（真实 CAS）。
    const d = await seedOrderPayment("cc-admin", 1000);
    expectStatus(await submitProof(d.orderNo, d.payment.id), 200, "提交凭证 cc-admin");
    const resultsD = await Promise.all(Array.from({ length: 5 }, () =>
      req("POST", `/v1/admin/qr-payments/${d.payment.id}/review`, {
        token: TOKENS.owner, slug: SLUG_A, body: { action: "APPROVE" },
      }),
    ));
    expect(resultsD.filter((r) => r.status === 200)).toHaveLength(1);
    expect(resultsD.filter((r) => r.status === 409)).toHaveLength(4);
    expect(await accounting(d.order.id, d.payment.id)).toMatchObject({ outboxPaid: 1, paidEvents: 1 });
  }, 90_000);

  it("支付异常：nonce 重放/金额不符/人工复核/取消/过期", async () => {
    const dev = await registerDevice("异常场景设备");

    // nonce 复用于其他事件拒绝；同 eventId 不同内容拒绝；账务不变。
    const a = await seedOrderPayment("ex-nonce", 1000);
    expectStatus(await submitProof(a.orderNo, a.payment.id), 200, "提交凭证 ex-nonce");
    const payloadA = payloadFor(a, 1000);
    const fixedNonce = `p2-nonce-fixed-${RUN}-abcdefgh`;
    expectStatus(await callback(dev.device, dev.secret, payloadA, { nonce: fixedNonce }), 200, "首次回调");
    const nonceReuse = await callback(dev.device, dev.secret,
      payloadFor(a, 1000, { eventId: `p2-evt-nonce2-${RUN}` }), { nonce: fixedNonce });
    expectStatus(nonceReuse, 409, "nonce 复用拒绝");
    const contentMismatch = await callback(dev.device, dev.secret,
      { ...payloadA, amountMinor: 999 });
    expectStatus(contentMismatch, 409, "同 eventId 不同内容拒绝");
    const badSignature = await callback(dev.device, dev.secret,
      payloadFor(a, 1000), { signature: "0".repeat(64) });
    expectStatus(badSignature, 401, "无效签名拒绝");
    const staleTs = await callback(dev.device, dev.secret, payloadFor(a, 1000),
      { timestamp: String(Math.floor(Date.now() / 1000) - 3600) });
    expectStatus(staleTs, 401, "过期时间戳拒绝");
    expect(await accounting(a.order.id, a.payment.id)).toMatchObject({ outboxPaid: 1, paidEvents: 1 });

    // 金额不符转人工复核，不入账；管理员确认后入账一次。
    const b = await seedOrderPayment("ex-amount", 2000);
    expectStatus(await submitProof(b.orderNo, b.payment.id), 200, "提交凭证 ex-amount");
    const mismatch = await callback(dev.device, dev.secret, payloadFor(b, 1900));
    expectStatus(mismatch, 200, "金额不符回调");
    expect(mismatch.body).toMatchObject({ outcome: "REVIEW_REQUIRED", reason: "AMOUNT_MISMATCH" });
    expect(await accounting(b.order.id, b.payment.id)).toMatchObject({
      orderStatus: "PENDING_PAYMENT", qrState: "REVIEW_REQUIRED", outboxPaid: 0,
    });
    const reviewList = await req("GET", "/v1/admin/qr-payments?category=REVIEW_REQUIRED", {
      token: TOKENS.readonly, slug: SLUG_A,
    });
    expectStatus(reviewList, 200, "只读财务看待人工复核分类");
    expect((reviewList.body.items ?? []).some((i) => i.id === b.payment.id)).toBe(true);
    expectStatus(await req("POST", `/v1/admin/qr-payments/${b.payment.id}/review`, {
      token: TOKENS.owner, slug: SLUG_A, body: { action: "APPROVE", note: "已核对到账" },
    }), 200, "人工复核确认");
    expect(await accounting(b.order.id, b.payment.id)).toMatchObject({
      orderStatus: "PROCESSING", qrState: "CONFIRMED", outboxPaid: 1,
    });

    // 备注不符同样转复核；拒绝后设备迟到回调转复核，重开确认闭环。
    const c = await seedOrderPayment("ex-reference", 1000);
    expectStatus(await submitProof(c.orderNo, c.payment.id), 200, "提交凭证 ex-reference");
    const refMismatch = await callback(dev.device, dev.secret,
      payloadFor(c, 1000, { reference: "WRONG-REFERENCE" }));
    expect(refMismatch.body.outcome).toBe("REVIEW_REQUIRED");
    expectStatus(await req("POST", `/v1/admin/qr-payments/${c.payment.id}/review`, {
      token: TOKENS.owner, slug: SLUG_A, body: { action: "REJECT" },
    }), 200, "复核拒绝");
    expect(await accounting(c.order.id, c.payment.id)).toMatchObject({
      orderStatus: "PENDING_PAYMENT", qrState: "REJECTED", outboxPaid: 0,
    });
    const late = await callback(dev.device, dev.secret, payloadFor(c, 1000));
    expect(late.body).toMatchObject({ outcome: "REVIEW_REQUIRED", reason: "CALLBACK_AFTER_REJECT" });
    expectStatus(await req("POST", `/v1/admin/qr-payments/${c.payment.id}/review`, {
      token: TOKENS.owner, slug: SLUG_A, body: { action: "APPROVE" },
    }), 200, "迟到到账复核确认");
    expect(await accounting(c.order.id, c.payment.id)).toMatchObject({ orderStatus: "PROCESSING", outboxPaid: 1 });

    // 客户取消订单：支付单同步关闭，迟到回调只转复核不自动入账。
    const d = await seedOrderPayment("ex-cancel", 1000);
    expectStatus(await submitProof(d.orderNo, d.payment.id), 200, "提交凭证 ex-cancel");
    const cancelled = await req("POST", `/v1/orders/${d.orderNo}/cancel`, {
      slug: SLUG_A, body: { accessToken: ORDER_ACCESS_TOKEN, reason: "验收取消" },
    });
    expectStatus(cancelled, 200, "客户取消订单");
    expect(cancelled.body.status).toBe("CANCELLED");
    expect(await accounting(d.order.id, d.payment.id)).toMatchObject({
      orderStatus: "CANCELLED", paymentStatus: "FAILED", qrState: "REJECTED", outboxPaid: 0,
    });
    const afterCancel = await callback(dev.device, dev.secret, payloadFor(d, 1000));
    expect(afterCancel.body.outcome).toBe("REVIEW_REQUIRED");
    expect(await accounting(d.order.id, d.payment.id)).toMatchObject({
      orderStatus: "CANCELLED", outboxPaid: 0, paidEvents: 0,
    });

    // 订单过期：查询触发过期关闭，支付单 EXPIRED，迟到回调转复核不入账。
    const e = await seedOrderPayment("ex-expire", 1000, {
      expiresAt: new Date(Date.now() - 60_000),
    });
    const viewed = await req("GET", `/v1/orders/${e.orderNo}?accessToken=${ORDER_ACCESS_TOKEN}`, {
      slug: SLUG_A,
    });
    expectStatus(viewed, 200, "查询过期订单");
    expect(viewed.body.status).toBe("EXPIRED");
    expect(await accounting(e.order.id, e.payment.id)).toMatchObject({
      orderStatus: "EXPIRED", paymentStatus: "FAILED", qrState: "EXPIRED", outboxPaid: 0,
    });
    const afterExpire = await callback(dev.device, dev.secret, payloadFor(e, 1000));
    expect(afterExpire.body.outcome).toBe("REVIEW_REQUIRED");
    // 迟到回调已把过期单转人工复核，订单仍过期、不入账。
    expect(await accounting(e.order.id, e.payment.id)).toMatchObject({
      orderStatus: "EXPIRED", qrState: "REVIEW_REQUIRED", outboxPaid: 0, paidEvents: 0,
    });
    // 无迟到回调的过期单可由管理员重新开放到人工复核（不直接入账）。
    const f = await seedOrderPayment("ex-expire-reopen", 1000, {
      expiresAt: new Date(Date.now() - 60_000),
    });
    expectStatus(await req("GET", `/v1/orders/${f.orderNo}?accessToken=${ORDER_ACCESS_TOKEN}`, {
      slug: SLUG_A,
    }), 200, "查询过期订单2");
    expect(await accounting(f.order.id, f.payment.id)).toMatchObject({ qrState: "EXPIRED" });
    expectStatus(await req("POST", `/v1/admin/qr-payments/${f.payment.id}/review`, {
      token: TOKENS.owner, slug: SLUG_A, body: { action: "REOPEN" },
    }), 200, "过期单重新开放");
    expect(await accounting(f.order.id, f.payment.id)).toMatchObject({
      qrState: "REVIEW_REQUIRED", outboxPaid: 0,
    });
  }, 90_000);

  it("支付创建幂等与跨租户回调不泄露", async () => {
    const seeded = await seedOrderPayment("ex-create", 1500);
    // 删除种子支付单，改走真实创建支付接口验证幂等键。
    await owner.payment.delete({ where: { id: seeded.payment.id } });
    const create = () => req("POST", `/v1/orders/${seeded.orderNo}/payments`, {
      slug: SLUG_A,
      body: { providerCode: "qr-alipay", accessToken: ORDER_ACCESS_TOKEN },
      headers: { "idempotency-key": `p2-create-pay-${RUN}` },
    });
    const first = await create();
    expectStatus(first, 201, "创建扫码支付");
    const replay = await create();
    expectStatus(replay, 200, "创建支付幂等回放");
    expect(replay.body.id).toBe(first.body.id);
    expect(await owner.payment.count({ where: { tenantId: ids.tenantA, orderId: seeded.order.id } })).toBe(1);

    // 跨租户/不存在 paymentId 回调统一 404，不入账。
    const dev = await registerDevice("跨租户对照设备");
    const cross = await callback(dev.device, dev.secret, payloadFor(seeded, 1500, {
      paymentId: `p2-not-exist-${RUN}`,
    }));
    expectStatus(cross, 404, "不存在支付单回调");
    expect(cross.body).toMatchObject({ outcome: "REJECTED", reason: "PAYMENT_NOT_FOUND" });
    expect(await accounting(seeded.order.id, first.body.id as string)).toMatchObject({
      orderStatus: "PENDING_PAYMENT", outboxPaid: 0,
    });
  }, 60_000);
});
