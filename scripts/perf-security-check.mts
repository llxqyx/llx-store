/**
 * 隔离性能与安全测试脚本（不连接生产、不连接真实数据库）。
 *
 * 运行：./node_modules/.bin/tsx scripts/perf-security-check.mts
 * 退出码：0 = 硬性安全不变量全部成立（允许 WARN 已知弱点）；
 *         1 = 存在 FAIL。
 *
 * 方法与边界：
 * - 使用真实 Fastify 路由（buildApp + inject，不监听端口）与内存假 Prisma
 *   （apps/api/test/helpers/fake-prisma.ts）。假库模拟唯一约束与串行化事务
 *   回滚，比 PostgreSQL 默认 READ COMMITTED 更强；因此本脚本证明的是
 *   路由逻辑、幂等与唯一约束兜底，不证明真实库行锁、RLS 与索引性能。
 * - 延迟为进程内 inject 延迟（含假库），不能外推为生产 QPS/延迟。
 * - 备份部分只验证脚本的生产主机守卫、确认门与 openssl 加密层往返；
 *   无 PostgreSQL 客户端时真实 pg_dump/pg_restore 演练明确记为未测。
 */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildApp } from "../apps/api/src/app.js";
import { hashPassword, hashToken } from "../apps/api/src/auth.js";
import type { ApiConfig } from "../apps/api/src/config.js";
import { reconcileBalance, calculateMerchantSplit } from "../apps/api/src/consistency-service.js";
import { evaluateLoginAnomaly, type LoginEvent } from "../apps/api/src/login-anomaly.js";
import { MockPaymentAdapter } from "../apps/api/src/payment-adapters.js";
import { authHash, encryptSecret } from "../apps/api/src/secret.js";
import { testSecretFields, TEST_AUTH_HASH_KEY } from "../apps/api/test/helpers/test-config.js";
import { createFakePrisma, type FakePrisma } from "../apps/api/test/helpers/fake-prisma.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const APP_SECRET = "perf-security-secret-1234567890ab";
const MOCK_SECRET = "perf-mock-payment-secret-1234567890";
const CHROME = "Mozilla/5.0 Chrome/120.0 Safari/537.36";

type Status = "PASS" | "WARN" | "FAIL" | "SKIP";
interface Check {
  name: string;
  status: Status;
  detail: string;
}
const checks: Check[] = [];
function check(name: string, ok: boolean, detail: string, warnOnly = false): void {
  checks.push({ name, status: ok ? "PASS" : warnOnly ? "WARN" : "FAIL", detail });
}
function skip(name: string, detail: string): void {
  checks.push({ name, status: "SKIP", detail });
}

interface PerfRow {
  scenario: string;
  n: number;
  ok: number;
  statuses: string;
  p50ms: number;
  p95ms: number;
  maxMs: number;
  perSecond: number;
}
const perfRows: PerfRow[] = [];

function percentile(sorted: number[], ratio: number): number {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * ratio))];
}

async function concurrent(
  scenario: string,
  n: number,
  fn: (index: number) => Promise<{ statusCode: number }>,
): Promise<Array<{ statusCode: number; body: string; json: () => any; headers: any }>> {
  const started = performance.now();
  const durations: number[] = [];
  const results = await Promise.all(
    Array.from({ length: n }, async (_, index) => {
      const begin = performance.now();
      const result = (await fn(index)) as any;
      durations.push(performance.now() - begin);
      return result;
    }),
  );
  const elapsed = (performance.now() - started) / 1000;
  durations.sort((a, b) => a - b);
  const counts = new Map<number, number>();
  for (const result of results) counts.set(result.statusCode, (counts.get(result.statusCode) ?? 0) + 1);
  perfRows.push({
    scenario,
    n,
    ok: results.filter((r) => r.statusCode < 300).length,
    statuses: [...counts.entries()].map(([code, count]) => `${code}×${count}`).join(" "),
    p50ms: Math.round(percentile(durations, 0.5) * 10) / 10,
    p95ms: Math.round(percentile(durations, 0.95) * 10) / 10,
    maxMs: Math.round(durations[durations.length - 1] * 10) / 10,
    perSecond: Math.round(n / elapsed),
  });
  return results;
}

function ipOf(index: number): string {
  return `203.0.${Math.floor(index / 250) + 1}.${(index % 250) + 1}`;
}

async function makeApp(fake: FakePrisma, storageDir: string) {
  const config: ApiConfig = {
    nodeEnv: "test",
    host: "127.0.0.1",
    port: 4000,
    databaseUrl: "postgresql://llx:password@localhost:5432/llx_store",
    ...testSecretFields(APP_SECRET),
    mockPaymentSecret: MOCK_SECRET,
    corsOrigins: ["http://localhost:3000"],
    allowDevTenantHeader: true,
    exposeDevAuthTokens: true,
    sessionTtlDays: 30,
    cookieSecure: true,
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
    publicApiUrl: "http://localhost:4000",
    domainSystemSuffix: "example.com",
  };
  return buildApp({
    config,
    prisma: fake.prisma,
    checkDatabase: async () => undefined,
    checkRedisConnection: async () => undefined,
    sendAuthEmail: async () => undefined,
  });
}

function seedTenant(fake: FakePrisma, id: string, slug: string) {
  return fake.seed("tenant", [
    {
      id,
      slug,
      name: `Store ${slug}`,
      mode: "INDEPENDENT",
      status: "ACTIVE",
      defaultCurrency: "CNY",
      timezone: "Asia/Shanghai",
      inviteCode: `INV-${slug.toUpperCase()}`,
      hierarchyPath: `/${id}/`,
      depth: 0,
      parentTenantId: null,
    },
  ])[0];
}

function seedUserWithSession(
  fake: FakePrisma,
  id: string,
  email: string,
  passwordHash: string,
  options: { platformAdmin?: boolean } = {},
): string {
  fake.seed("user", [
    {
      id,
      email,
      passwordHash,
      displayName: id,
      status: "ACTIVE",
      emailVerifiedAt: new Date(),
      mfaEnabled: false,
      mfaSecretEncrypted: null,
    },
  ]);
  if (options.platformAdmin) {
    fake.seed("platformAdmin", [
      { id: `pa-${id}`, userId: id, role: "SUPER_ADMIN", status: "ACTIVE" },
    ]);
  }
  const token = `token-${id}-${randomBytes(8).toString("hex")}`;
  fake.seed("session", [
    {
      id: `session-${id}`,
      userId: id,
      tokenHash: hashToken(token),
      expiresAt: new Date(Date.now() + 86_400_000),
      revokedAt: null,
      lastSeenAt: new Date(),
      ipHash: authHash(TEST_AUTH_HASH_KEY, "203.0.113.10"),
      userAgent: CHROME,
      createdAt: new Date(Date.now() - 86_400_000),
    },
  ]);
  return token;
}

function seedMember(fake: FakePrisma, tenantId: string, userId: string, email: string) {
  fake.seed("tenantMember", [
    {
      id: `member-${tenantId}-${userId}`,
      tenantId,
      userId,
      email,
      role: "OWNER",
      status: "ACTIVE",
      acceptedAt: new Date(),
    },
  ]);
}

function seedProduct(
  fake: FakePrisma,
  tenantId: string,
  id: string,
  stock: number,
  reservedStock = 0,
) {
  return fake.seed("product", [
    {
      id,
      tenantId,
      categoryId: null,
      sku: `SKU-${id}`,
      slug: id,
      name: `Product ${id}`,
      description: null,
      kind: "PHYSICAL",
      fulfillmentMode: "MANUAL",
      status: "ACTIVE",
      priceMinor: 1000,
      compareAtPriceMinor: null,
      currency: "CNY",
      stock,
      reservedStock,
    },
  ])[0];
}

async function main(): Promise<void> {
  const storageDir = await mkdtemp(path.join(tmpdir(), "llx-perf-storage-"));
  const passwordHash = await hashPassword("correct-horse-123");
  try {
    /* ---------------- 基础吞吐（inject） ---------------- */
    {
      const fake = createFakePrisma();
      seedTenant(fake, "tenant-a", "alpha");
      seedProduct(fake, "tenant-a", "product-1", 100);
      const app = await makeApp(fake, storageDir);
      await concurrent("GET /health 并发", 200, (i) =>
        app.inject({ method: "GET", url: "/health", remoteAddress: ipOf(i) }),
      );
      const catalog = await concurrent("GET /v1/products 并发", 200, (i) =>
        app.inject({
          method: "GET",
          url: "/v1/products",
          remoteAddress: ipOf(i),
          headers: { "x-tenant-slug": "alpha" },
        }),
      );
      check(
        "商品列表并发可用",
        catalog.every((r) => r.statusCode === 200),
        `200 请求状态分布见性能表`,
      );
      await app.close();
    }

    /* ---------------- 并发开店 ---------------- */
    {
      const fake = createFakePrisma();
      const tokens: string[] = [];
      for (let i = 0; i < 50; i += 1) {
        tokens.push(
          seedUserWithSession(fake, `applicant-${i}`, `applicant-${i}@example.com`, passwordHash),
        );
      }
      const app = await makeApp(fake, storageDir);
      const samePrefix = await concurrent("开店申请同前缀并发", 50, (i) =>
        app.inject({
          method: "POST",
          url: "/v1/commercial/applications",
          remoteAddress: ipOf(i),
          headers: { authorization: `Bearer ${tokens[i]}` },
          payload: {
            storeName: `Shop ${i}`,
            prefix: "contested",
            planCode: "basic",
            billingCycle: "MONTHLY",
            idempotencyKey: `apply-contested-${i}`,
          },
        }),
      );
      const created = samePrefix.filter((r) => r.statusCode === 201).length;
      check(
        "并发同前缀开店仅一家成功",
        created === 1 && fake.tables.storeApplication.length === 1,
        `201×${created}，申请记录 ${fake.tables.storeApplication.length} 条，其余为冲突拒绝`,
      );

      const replay = await concurrent("开店申请同幂等键并发", 20, (i) =>
        app.inject({
          method: "POST",
          url: "/v1/commercial/applications",
          remoteAddress: ipOf(100 + i),
          headers: { authorization: `Bearer ${tokens[1]}` },
          payload: {
            storeName: "Replay Shop",
            prefix: "replayshop",
            planCode: "basic",
            billingCycle: "MONTHLY",
            idempotencyKey: "apply-replay-0001",
          },
        }),
      );
      const replayCreated = replay.filter((r) => r.statusCode === 201).length;
      const replayOk = replay.filter((r) => r.statusCode === 200).length;
      const replayConflict = replay.filter((r) => r.statusCode === 409).length;
      check(
        "同幂等键并发不重复建申请",
        replayCreated === 1 &&
          fake.tables.storeApplication.filter((row) => row.prefix === "replayshop").length === 1,
        `201×${replayCreated} 200回放×${replayOk} 409×${replayConflict}`,
      );
      check(
        "同幂等键并发应全部回放成功而非 409",
        replayConflict === 0,
        `409×${replayConflict}：竞态下唯一约束兜底返回冲突，客户端重试可回放；建议捕获 P2002 后回读回放`,
        true,
      );
      await app.close();
    }

    /* ---------------- 开店支付确认并发（建店） ---------------- */
    {
      const fake = createFakePrisma();
      const adminToken = seedUserWithSession(fake, "platform-1", "platform@example.com", passwordHash, {
        platformAdmin: true,
      });
      seedUserWithSession(fake, "buyer-1", "buyer@example.com", passwordHash);
      fake.seed("storeApplication", [
        {
          id: "application-1",
          userId: "buyer-1",
          storeName: "New Shop",
          prefix: "newshop",
          hostname: "newshop.example.com",
          intro: null,
          avatarUrl: null,
          planCode: "basic",
          billingCycle: "MONTHLY",
          parentTenantId: null,
          status: "PENDING_PAYMENT",
          expiresAt: new Date(Date.now() + 86_400_000),
          idempotencyKey: "apply-newshop-1",
          createdTenantId: null,
        },
      ]);
      fake.seed("platformSubscriptionOrder", [
        {
          id: "sub-order-1",
          orderNo: "SUB20261226001",
          userId: "buyer-1",
          applicationId: "application-1",
          tenantId: null,
          type: "NEW",
          planCode: "basic",
          cycle: "MONTHLY",
          amountMinor: 2900,
          currency: "CNY",
          status: "PENDING",
          idempotencyKey: "apply-newshop-1:order",
          expiresAt: new Date(Date.now() + 86_400_000),
          meta: {},
        },
      ]);
      const app = await makeApp(fake, storageDir);
      const confirms = await concurrent("开店确认支付并发", 20, (i) =>
        app.inject({
          method: "POST",
          url: "/v1/commercial/platform/subscription-orders/sub-order-1/confirm-payment",
          remoteAddress: ipOf(i),
          headers: { authorization: `Bearer ${adminToken}` },
          payload: {},
        }),
      );
      const first = confirms.filter((r) => r.statusCode === 200 && !r.json().alreadyConfirmed).length;
      const replayed = confirms.filter((r) => r.statusCode === 200 && r.json().alreadyConfirmed).length;
      check(
        "并发确认支付仅建店一次",
        first === 1 && replayed === 19 && fake.tables.tenant.length === 1,
        `首次确认×${first} 回放×${replayed} 店铺记录 ${fake.tables.tenant.length} 条（真实库靠行锁 FOR UPDATE）`,
      );
      await app.close();
    }

    /* ---------------- 并发下单与库存 ---------------- */
    {
      const fake = createFakePrisma();
      seedTenant(fake, "tenant-a", "alpha");
      seedProduct(fake, "tenant-a", "product-1", 10);
      const app = await makeApp(fake, storageDir);
      const orders = await concurrent("并发下单抢库存(库存10)", 50, (i) =>
        app.inject({
          method: "POST",
          url: "/v1/orders",
          remoteAddress: ipOf(i),
          headers: { "x-tenant-slug": "alpha", "idempotency-key": `order-race-${i}` },
          payload: { email: `buyer-${i}@example.com`, items: [{ productId: "product-1", quantity: 1 }] },
        }),
      );
      const product = fake.tables.product[0];
      check(
        "库存不超卖",
        orders.filter((r) => r.statusCode === 201).length === 10 &&
          product.reservedStock === 10 &&
          fake.tables.order.length === 10 &&
          fake.tables.inventoryLedger.length === 10,
        `成功订单 ${fake.tables.order.length}，预留库存 ${product.reservedStock}/10，库存流水 ${fake.tables.inventoryLedger.length} 条`,
      );

      const sameKey = await concurrent("同幂等键并发下单", 20, (i) =>
        app.inject({
          method: "POST",
          url: "/v1/orders",
          remoteAddress: ipOf(200 + i),
          headers: { "x-tenant-slug": "alpha", "idempotency-key": "order-same-key-1" },
          payload: { email: "same@example.com", items: [{ productId: "product-1", quantity: 1 }] },
        }),
      );
      // 库存已抢完：同幂等键请求要么回放已有订单（本场景无已有），要么库存不足/冲突；
      // 关键不变量是不产生重复订单且预留不超库存。
      check(
        "同幂等键并发不重复下单",
        fake.tables.order.length === 10 && product.reservedStock === 10,
        `状态分布 ${sameKey.map((r) => r.statusCode).join(",")}，订单总数仍 ${fake.tables.order.length}`,
      );
      await app.close();

      // 事务回滚：第二件商品库存不足时第一件预留必须回滚。
      const fake2 = createFakePrisma();
      seedTenant(fake2, "tenant-a", "alpha");
      seedProduct(fake2, "tenant-a", "product-1", 5);
      seedProduct(fake2, "tenant-a", "product-2", 0);
      const app2 = await makeApp(fake2, storageDir);
      const rolledBack = await app2.inject({
        method: "POST",
        url: "/v1/orders",
        remoteAddress: "203.0.113.10",
        headers: { "x-tenant-slug": "alpha", "idempotency-key": "order-rollback-1" },
        payload: {
          email: "buyer@example.com",
          items: [
            { productId: "product-1", quantity: 2 },
            { productId: "product-2", quantity: 1 },
          ],
        },
      });
      check(
        "下单事务回滚释放已预留库存",
        rolledBack.statusCode === 400 &&
          fake2.tables.product[0].reservedStock === 0 &&
          (fake2.tables.order?.length ?? 0) === 0,
        `状态 ${rolledBack.statusCode}，product-1 预留 ${fake2.tables.product[0].reservedStock}（假库快照回滚；真实库靠事务）`,
      );
      await app2.close();
    }

    /* ---------------- 支付回调 ---------------- */
    {
      const fake = createFakePrisma();
      seedTenant(fake, "tenant-a", "alpha");
      seedTenant(fake, "tenant-b", "beta");
      fake.seed("paymentProviderConfig", [
        {
          id: "provider-1",
          tenantId: "tenant-a",
          code: "mock",
          name: "Mock",
          type: "MOCK",
          enabled: true,
          merchantId: "mock-merchant",
          encryptedSecret: encryptSecret(MOCK_SECRET, testSecretFields(APP_SECRET).dataEncryptionKeyring, "payment-provider-secret"),
          config: {},
        },
      ]);
      fake.seed("order", [
        {
          id: "order-1",
          tenantId: "tenant-a",
          orderNo: "LLX20261226001",
          email: "buyer@example.com",
          status: "PENDING_PAYMENT",
          subtotalMinor: 1000,
          totalMinor: 1000,
          currency: "CNY",
          userId: null,
          tenantCustomerId: null,
          accessTokenHash: hashToken("order-access-token-123456"),
          idempotencyKey: "order-webhook-1",
          requestHash: "x",
          expiresAt: new Date(Date.now() + 1_800_000),
          pointsEarned: 0,
        },
      ]);
      fake.seed("payment", [
        {
          id: "payment-1",
          tenantId: "tenant-a",
          orderId: "order-1",
          providerConfigId: "provider-1",
          provider: "mock",
          status: "PENDING",
          amountMinor: 1000,
          currency: "CNY",
          refundedMinor: 0,
          providerTradeId: "mock_payment-1",
          idempotencyKey: "payment-1-key",
        },
      ]);
      const app = await makeApp(fake, storageDir);
      const adapter = new MockPaymentAdapter(MOCK_SECRET);
      const payload = {
        eventId: "evt-race-1",
        eventType: "payment.succeeded" as const,
        orderNo: "LLX20261226001",
        paymentId: "payment-1",
        providerTradeId: "mock_payment-1",
        amountMinor: 1000,
        currency: "CNY",
        merchantId: "mock-merchant",
        occurredAt: new Date().toISOString(),
      };
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = adapter.sign(payload, timestamp);
      const callbacks = await concurrent("支付回调同事件并发", 30, (i) =>
        app.inject({
          method: "POST",
          url: "/v1/payments/webhooks/provider-1",
          remoteAddress: ipOf(i),
          headers: {
            "x-tenant-slug": "alpha",
            "x-llx-signature": signature,
            "x-llx-timestamp": timestamp,
          },
          payload,
        }),
      );
      const paidOutbox = (fake.tables.outboxEvent ?? []).filter(
        (row) => row.eventType === "order.paid",
      ).length;
      check(
        "回调并发仅处理一次",
        fake.tables.order[0].status === "PAID" && paidOutbox === 1,
        `订单状态 ${fake.tables.order[0].status}，order.paid 事件 ${paidOutbox} 条，回调状态分布见性能表`,
      );
      check(
        "回调并发重复投递应回放成功而非冲突",
        callbacks.every((r) => r.statusCode === 200),
        `非 200 数 ${callbacks.filter((r) => r.statusCode !== 200).length}：竞态下唯一约束返回 409，支付方重试后可回放；建议捕获 P2002 后回读`,
        true,
      );

      const badSignature = await app.inject({
        method: "POST",
        url: "/v1/payments/webhooks/provider-1",
        remoteAddress: "203.0.113.20",
        headers: {
          "x-tenant-slug": "alpha",
          "x-llx-signature": "deadbeef",
          "x-llx-timestamp": timestamp,
        },
        payload: { ...payload, eventId: "evt-bad-sig" },
      });
      check("回调坏签名拒绝", badSignature.statusCode === 401, `状态 ${badSignature.statusCode}`);
      check(
        "坏签名回调事件应留痕审计",
        (fake.tables.webhookEvent ?? []).some((row) => row.eventId === "evt-bad-sig"),
        "当前实现先建事件再抛错，事务回滚使 REJECTED 记录不落库，攻击回调无审计痕迹",
        true,
      );

      const amountMismatchPayload = { ...payload, eventId: "evt-amount", amountMinor: 1 };
      const amountMismatch = await app.inject({
        method: "POST",
        url: "/v1/payments/webhooks/provider-1",
        remoteAddress: "203.0.113.21",
        headers: {
          "x-tenant-slug": "alpha",
          "x-llx-signature": adapter.sign(amountMismatchPayload, timestamp),
          "x-llx-timestamp": timestamp,
        },
        payload: amountMismatchPayload,
      });
      check(
        "回调金额不符拒绝且不改订单",
        amountMismatch.statusCode === 400 && fake.tables.order[0].totalMinor === 1000,
        `状态 ${amountMismatch.statusCode}（金额校验在状态变更前；同上，拒绝记录随事务回滚）`,
      );

      const expiredTimestamp = String(Math.floor(Date.now() / 1000) - 3600);
      const expired = await app.inject({
        method: "POST",
        url: "/v1/payments/webhooks/provider-1",
        remoteAddress: "203.0.113.22",
        headers: {
          "x-tenant-slug": "alpha",
          "x-llx-signature": adapter.sign({ ...payload, eventId: "evt-expired" }, expiredTimestamp),
          "x-llx-timestamp": expiredTimestamp,
        },
        payload: { ...payload, eventId: "evt-expired" },
      });
      check("回调过期时间戳拒绝", expired.statusCode === 401, `状态 ${expired.statusCode}`);

      const crossTenant = await app.inject({
        method: "POST",
        url: "/v1/payments/webhooks/provider-1",
        remoteAddress: "203.0.113.23",
        headers: {
          "x-tenant-slug": "beta",
          "x-llx-signature": signature,
          "x-llx-timestamp": timestamp,
        },
        payload: { ...payload, eventId: "evt-cross-tenant" },
      });
      check(
        "跨租户回调网关不可见",
        crossTenant.statusCode === 404,
        `以 beta 店铺上下文调用 alpha 网关状态 ${crossTenant.statusCode}`,
      );
      await app.close();
    }

    /* ---------------- 账本过账与冲正并发 ---------------- */
    {
      const fake = createFakePrisma();
      seedTenant(fake, "tenant-a", "alpha");
      seedTenant(fake, "tenant-b", "beta");
      const ownerToken = seedUserWithSession(fake, "owner-a", "owner-a@example.com", passwordHash);
      seedMember(fake, "tenant-a", "owner-a", "owner-a@example.com");
      fake.seed("fundSplit", [
        {
          id: "split-1",
          tenantId: "tenant-a",
          orderNo: "LLX20261226001",
          orderId: null,
          merchantName: "Merchant",
          totalMinor: 10000,
          platformMinor: 1000,
          branchMinor: 2000,
          merchantMinor: 5000,
          costMinor: 2000,
          costEstimated: false,
          status: "READY",
        },
      ]);
      const app = await makeApp(fake, storageDir);
      const posts = await concurrent("账本分账过账并发", 20, (i) =>
        app.inject({
          method: "POST",
          url: "/v1/admin/operations-center/fund-splits/split-1/post",
          remoteAddress: ipOf(i),
          headers: { authorization: `Bearer ${ownerToken}`, "x-tenant-slug": "alpha" },
          payload: {},
        }),
      );
      const entries = fake.tables.financeLedgerEntry ?? [];
      const balanceSum = (fake.tables.fundAccount ?? []).reduce(
        (sum, row) => sum + row.balanceMinor,
        0,
      );
      check(
        "账本过账并发不重复记账",
        posts.every((r) => r.statusCode === 200) && entries.length === 3 && balanceSum === 8000,
        `流水 ${entries.length} 条，账户余额合计 ${balanceSum} 分（平台1000+分店2000+商家5000）`,
      );

      fake.seed("refund", [
        {
          id: "refund-1",
          tenantId: "tenant-a",
          orderId: "order-1",
          paymentId: "payment-1",
          amountMinor: 4000,
          status: "SUCCEEDED",
          providerRefundId: "rf-1",
        },
      ]);
      const reversals = await concurrent("账本退款冲正并发", 20, (i) =>
        app.inject({
          method: "POST",
          url: "/v1/admin/operations-center/fund-splits/split-1/refund-reversal",
          remoteAddress: ipOf(100 + i),
          headers: { authorization: `Bearer ${ownerToken}`, "x-tenant-slug": "alpha" },
          payload: { refundId: "refund-1", refundMinor: 4000 },
        }),
      );
      const reversalEntries = (fake.tables.financeLedgerEntry ?? []).filter(
        (row) => row.category === "REFUND_REVERSAL",
      );
      const reversalSum = reversalEntries.reduce((sum, row) => sum + row.amountMinor, 0);
      check(
        "退款冲正并发仅冲正一次且金额守恒",
        reversals.every((r) => r.statusCode === 200) && reversalSum === 4000,
        `冲正流水 ${reversalEntries.length} 条合计 ${reversalSum} 分`,
      );

      const reconciliation = await app.inject({
        method: "GET",
        url: "/v1/admin/operations-center/finance-reconciliation",
        headers: { authorization: `Bearer ${ownerToken}`, "x-tenant-slug": "alpha" },
      });
      check(
        "对账平衡",
        reconciliation.statusCode === 200 && reconciliation.json().balanced === true,
        `balanced=${reconciliation.json().balanced} difference=${reconciliation.json().differenceMinor}`,
      );

      const crossPost = await app.inject({
        method: "POST",
        url: "/v1/admin/operations-center/fund-splits/split-1/post",
        headers: { authorization: `Bearer ${ownerToken}`, "x-tenant-slug": "beta" },
        payload: {},
      });
      check(
        "跨租户账本过账被拒绝",
        crossPost.statusCode === 403 || crossPost.statusCode === 404,
        `alpha 店主以 beta 上下文过账状态 ${crossPost.statusCode}`,
      );
      await app.close();
    }

    /* ---------------- 跨租户越权 ---------------- */
    {
      const fake = createFakePrisma();
      seedTenant(fake, "tenant-a", "alpha");
      seedTenant(fake, "tenant-b", "beta");
      const ownerToken = seedUserWithSession(fake, "owner-a", "owner-a@example.com", passwordHash);
      seedMember(fake, "tenant-a", "owner-a", "owner-a@example.com");
      seedProduct(fake, "tenant-b", "product-b", 10);
      fake.seed("order", [
        {
          id: "order-b",
          tenantId: "tenant-b",
          orderNo: "LLXB001",
          email: "b@example.com",
          status: "PENDING_PAYMENT",
          subtotalMinor: 1000,
          totalMinor: 1000,
          currency: "CNY",
          userId: null,
          tenantCustomerId: null,
          accessTokenHash: hashToken("beta-order-token-123456789"),
          idempotencyKey: "order-b-key",
          requestHash: "x",
          expiresAt: new Date(Date.now() + 1_800_000),
          pointsEarned: 0,
        },
      ]);
      const app = await makeApp(fake, storageDir);
      const attempts: Array<[string, any]> = [
        [
          "跨租户读后台订单",
          await app.inject({
            method: "GET",
            url: "/v1/admin/orders",
            headers: { authorization: `Bearer ${ownerToken}`, "x-tenant-slug": "beta" },
          }),
        ],
        [
          "跨租户读存储资产",
          await app.inject({
            method: "GET",
            url: "/v1/admin/storage/assets",
            headers: { authorization: `Bearer ${ownerToken}`, "x-tenant-slug": "beta" },
          }),
        ],
        [
          "普通店主访问平台接口",
          await app.inject({
            method: "GET",
            url: "/v1/commercial/platform/overview",
            headers: { authorization: `Bearer ${ownerToken}` },
          }),
        ],
        [
          "无令牌读他人订单",
          await app.inject({
            method: "GET",
            url: "/v1/orders/LLXB001",
            headers: { "x-tenant-slug": "beta" },
          }),
        ],
        [
          "用 A 店上下文购买 B 店商品",
          await app.inject({
            method: "POST",
            url: "/v1/orders",
            headers: { "x-tenant-slug": "alpha", "idempotency-key": "cross-product-1" },
            payload: { email: "x@example.com", items: [{ productId: "product-b", quantity: 1 }] },
          }),
        ],
        [
          "未登录访问后台",
          await app.inject({
            method: "GET",
            url: "/v1/admin/orders",
            headers: { "x-tenant-slug": "alpha" },
          }),
        ],
      ];
      for (const [name, response] of attempts) {
        check(name, response.statusCode >= 400, `状态 ${response.statusCode}`);
      }
      await app.close();
    }

    /* ---------------- 限流与 Cookie ---------------- */
    {
      const fake = createFakePrisma();
      seedTenant(fake, "tenant-a", "alpha");
      seedUserWithSession(fake, "owner-a", "owner-a@example.com", passwordHash);
      const app = await makeApp(fake, storageDir);
      // 限流计数在并发 inject 下会失真（全部误判超限），故顺序测量；
      // 真实 HTTP 并发下的计数准确性需在隔离环境用真实端口复测。
      const logins: any[] = [];
      const loginStarted = performance.now();
      for (let i = 0; i < 15; i += 1) {
        logins.push(
          await app.inject({
            method: "POST",
            url: "/v1/auth/login",
            remoteAddress: "203.0.113.200",
            headers: { "user-agent": CHROME },
            payload: { email: "owner-a@example.com", password: "wrong-password-123" },
          }),
        );
      }
      perfRows.push({
        scenario: "同 IP 登录限流顺序(上限10/分钟)",
        n: 15,
        ok: 0,
        statuses: `401×${logins.filter((r) => r.statusCode === 401).length} 429×${logins.filter((r) => r.statusCode === 429).length}`,
        p50ms: 0,
        p95ms: 0,
        maxMs: Math.round(performance.now() - loginStarted),
        perSecond: Math.round(15 / ((performance.now() - loginStarted) / 1000)),
      });
      const limited = logins.filter((r) => r.statusCode === 429).length;
      check(
        "登录接口限流生效",
        limited >= 1,
        `15 次同 IP 尝试中 429×${limited}，401×${logins.filter((r) => r.statusCode === 401).length}`,
      );

      const health: any[] = [];
      for (let i = 0; i < 320; i += 1) {
        health.push(
          await app.inject({ method: "GET", url: "/health", remoteAddress: "203.0.113.201" }),
        );
      }
      check(
        "全局限流生效",
        health.some((r) => r.statusCode === 429),
        `320 次同 IP 请求中 429×${health.filter((r) => r.statusCode === 429).length}`,
      );

      // owner-a 已因错密突发进入高风险步进，Cookie 用独立干净账户测。
      seedUserWithSession(fake, "cookie-user", "cookie@example.com", passwordHash);
      const login = await app.inject({
        method: "POST",
        url: "/v1/auth/login",
        remoteAddress: "203.0.113.10",
        headers: { "user-agent": CHROME },
        payload: { email: "cookie@example.com", password: "correct-horse-123" },
      });
      const cookie = String(login.headers["set-cookie"] ?? "");
      check(
        "会话 Cookie 安全属性",
        login.statusCode === 200 &&
          cookie.includes("HttpOnly") &&
          cookie.includes("Secure") &&
          cookie.includes("SameSite=Lax"),
        `状态 ${login.statusCode}，Cookie 含 HttpOnly/Secure/SameSite=Lax`,
      );
      const cookiePair = cookie.split(";")[0];
      const csrf = await app.inject({
        method: "POST",
        url: "/v1/auth/logout",
        headers: { cookie: cookiePair },
        payload: {},
      });
      check("Cookie 写操作 CSRF 校验", csrf.statusCode === 403, `缺 CSRF 头状态 ${csrf.statusCode}`);
      await app.close();
    }

    /* ---------------- 上传 ---------------- */
    {
      const fake = createFakePrisma();
      seedTenant(fake, "tenant-a", "alpha");
      seedTenant(fake, "tenant-b", "beta");
      const ownerToken = seedUserWithSession(fake, "owner-a", "owner-a@example.com", passwordHash);
      seedMember(fake, "tenant-a", "owner-a", "owner-a@example.com");
      const app = await makeApp(fake, storageDir);
      const authHeaders = { authorization: `Bearer ${ownerToken}`, "x-tenant-slug": "alpha" };

      const oversize = await app.inject({
        method: "POST",
        url: "/v1/admin/storage/uploads",
        headers: authHeaders,
        payload: {
          kind: "IMAGE",
          filename: "big.png",
          contentType: "image/png",
          sizeBytes: 11 * 1024 * 1024,
        },
      });
      check("图片超限拒绝", oversize.statusCode === 400, `11MB 图片状态 ${oversize.statusCode}`);

      const wrongType = await app.inject({
        method: "POST",
        url: "/v1/admin/storage/uploads",
        headers: authHeaders,
        payload: {
          kind: "IMAGE",
          filename: "evil.exe",
          contentType: "application/x-msdownload",
          sizeBytes: 1024,
        },
      });
      check("图片类型白名单", wrongType.statusCode === 400, `exe 冒充图片状态 ${wrongType.statusCode}`);

      const traversal = await app.inject({
        method: "POST",
        url: "/v1/admin/storage/uploads",
        headers: authHeaders,
        payload: {
          kind: "IMAGE",
          filename: "../../etc/passwd.png",
          contentType: "image/png",
          sizeBytes: 4,
        },
      });
      const asset = traversal.json().asset;
      check(
        "文件名路径穿越清理",
        traversal.statusCode === 200 &&
          !String(asset.objectKey).includes("..") &&
          String(asset.objectKey).startsWith("tenants/tenant-a/"),
        `objectKey=${asset.objectKey}`,
      );

      const uploadUrl = new URL(traversal.json().uploadUrl);
      const badToken = await app.inject({
        method: "PUT",
        url: `${uploadUrl.pathname}?token=invalid`,
        headers: { "content-type": "image/png" },
        payload: Buffer.from([1, 2, 3, 4]),
      });
      check("上传令牌校验", badToken.statusCode === 401, `坏令牌状态 ${badToken.statusCode}`);

      const sizeMismatch = await app.inject({
        method: "PUT",
        url: `${uploadUrl.pathname}${uploadUrl.search}`,
        headers: { "content-type": "image/png" },
        payload: Buffer.from([1, 2, 3]),
      });
      check("上传大小与声明一致性", sizeMismatch.statusCode === 400, `状态 ${sizeMismatch.statusCode}`);

      const uploaded = await app.inject({
        method: "PUT",
        url: `${uploadUrl.pathname}${uploadUrl.search}`,
        headers: { "content-type": "image/png" },
        payload: Buffer.from([1, 2, 3, 4]),
      });
      const completed = await app.inject({
        method: "POST",
        url: `/v1/admin/storage/assets/${asset.id}/complete`,
        headers: authHeaders,
        payload: {},
      });
      check(
        "上传全流程",
        uploaded.statusCode === 200 && completed.statusCode === 200,
        `PUT ${uploaded.statusCode}，complete ${completed.statusCode}`,
      );

      const crossComplete = await app.inject({
        method: "POST",
        url: `/v1/admin/storage/assets/${asset.id}/complete`,
        headers: { authorization: `Bearer ${ownerToken}`, "x-tenant-slug": "beta" },
        payload: {},
      });
      check(
        "跨租户完成上传被拒绝",
        crossComplete.statusCode === 403 || crossComplete.statusCode === 404,
        `状态 ${crossComplete.statusCode}`,
      );

      const unauthenticated = await app.inject({
        method: "POST",
        url: "/v1/admin/storage/uploads",
        headers: { "x-tenant-slug": "alpha" },
        payload: { kind: "IMAGE", filename: "a.png", contentType: "image/png", sizeBytes: 4 },
      });
      check("未登录禁止创建上传", unauthenticated.statusCode === 401, `状态 ${unauthenticated.statusCode}`);

      // 内容嗅探：声明 image/png 但内容为脚本，当前实现不校验魔数。
      const sniff = await app.inject({
        method: "POST",
        url: "/v1/admin/storage/uploads",
        headers: authHeaders,
        payload: {
          kind: "IMAGE",
          filename: "fake.png",
          contentType: "image/png",
          sizeBytes: 13,
        },
      });
      const sniffUrl = new URL(sniff.json().uploadUrl);
      await app.inject({
        method: "PUT",
        url: `${sniffUrl.pathname}${sniffUrl.search}`,
        headers: { "content-type": "image/png" },
        payload: Buffer.from("<script>x</script>".slice(0, 13)),
      });
      const sniffComplete = await app.inject({
        method: "POST",
        url: `/v1/admin/storage/assets/${sniff.json().asset.id}/complete`,
        headers: authHeaders,
        payload: {},
      });
      check(
        "上传内容魔数校验",
        sniffComplete.statusCode !== 200,
        "声明 PNG 的脚本内容可完成上传并以 image/png 公开下发；建议完成时校验文件魔数并做图片重编码/扫描",
        true,
      );
      await app.close();
    }

    /* ---------------- 纯逻辑性能 ---------------- */
    {
      const history: LoginEvent[] = Array.from({ length: 10_000 }, (_, i) => ({
        userId: "user-1",
        ipHash: `ip-${i % 50}`,
        userAgent: CHROME,
        success: i % 10 !== 0,
        at: new Date(Date.now() - i * 60_000),
      }));
      const started = performance.now();
      const iterations = 200;
      for (let i = 0; i < iterations; i += 1) {
        evaluateLoginAnomaly(history, {
          userId: "user-1",
          ipHash: "ip-1",
          userAgent: CHROME,
          success: true,
          at: new Date(),
        });
      }
      const perEvalMs = (performance.now() - started) / iterations;
      check(
        "异常检测性能(1万条历史)",
        perEvalMs < 5,
        `平均 ${perEvalMs.toFixed(3)} ms/次（路由实际只取 200 会话+15 分钟失败）`,
      );

      const entries = Array.from({ length: 100_000 }, (_, i) => ({
        direction: i % 3 === 0 ? "EXPENSE" : "INCOME",
        amountMinor: 100,
        status: "POSTED",
      }));
      const ledgerStarted = performance.now();
      reconcileBalance(0, 0, entries);
      const ledgerMs = performance.now() - ledgerStarted;
      const splitStarted = performance.now();
      for (let i = 0; i < 10_000; i += 1) {
        calculateMerchantSplit({ merchantName: "M", totalMinor: 10000, costMinor: 2000 });
      }
      const splitMs = performance.now() - splitStarted;
      check(
        "账本对账/分账计算性能",
        ledgerMs < 1000,
        `10 万条对账 ${ledgerMs.toFixed(1)} ms，1 万次分账计算 ${splitMs.toFixed(1)} ms（对账接口当前全表拉取流水，数据量大时应改聚合查询）`,
      );
    }

    /* ---------------- 备份守卫与加密层 ---------------- */
    {
      const run = (script: string, args: string[], env: Record<string, string>) =>
        spawnSync("bash", [path.join(ROOT, "scripts", script), ...args], {
          cwd: ROOT,
          env: { ...process.env, ...env },
          encoding: "utf8",
          timeout: 30_000,
        });

      const guardDir = await mkdtemp(path.join(tmpdir(), "llx-restore-guard-"));
      const guardDump = path.join(guardDir, "llx-store-test.dump");
      await writeFile(guardDump, "not-a-real-dump");
      const prodRestore = run("db-restore.sh", [guardDump], {
        DATABASE_URL: "postgresql://user:pass@example.com:5432/llx_store",
        CONFIRM_RESTORE: "yes",
      });
      check(
        "恢复脚本拒绝生产主机",
        prodRestore.status === 3,
        `退出码 ${prodRestore.status}（生产主机名守卫在恢复前拦截）`,
      );
      await rm(guardDir, { recursive: true, force: true });

      const prodBackup = run("db-backup.sh", [], {
        DATABASE_URL: "postgresql://user:pass@shop.example.com:5432/llx_store",
      });
      check(
        "备份脚本拒绝生产主机",
        prodBackup.status === 3,
        `退出码 ${prodBackup.status}`,
      );

      const backupDir = await mkdtemp(path.join(tmpdir(), "llx-backup-guard-"));
      const dummyDump = path.join(backupDir, "llx-store-test.dump");
      await writeFile(dummyDump, "not-a-real-dump");
      const noConfirm = run("db-restore.sh", [dummyDump], {
        DATABASE_URL: "postgresql://user:pass@127.0.0.1:5432/llx_drill",
      });
      check(
        "恢复脚本默认拒绝（需 CONFIRM_RESTORE=yes）",
        noConfirm.status === 2,
        `退出码 ${noConfirm.status}`,
      );

      const hasPgTools = spawnSync("bash", ["-lc", "command -v pg_dump && command -v pg_restore"], {
        encoding: "utf8",
      }).status === 0;
      if (!hasPgTools) {
        skip(
          "真实 pg_dump/pg_restore 隔离演练",
          "本机无 PostgreSQL 客户端工具，未执行；须在隔离环境按 scripts/db-backup-restore-drill.sh 复演",
        );
      } else {
        skip(
          "真实 pg_dump/pg_restore 隔离演练",
          "本机仅有 PostgreSQL 客户端、无服务端与隔离数据库，未执行；按演练脚本在隔离库复演",
        );
      }

      // openssl 加密层往返（与 db-backup.sh 相同参数）+ 篡改检测。
      const plain = path.join(backupDir, "plain.bin");
      const encrypted = path.join(backupDir, "plain.bin.enc");
      const decrypted = path.join(backupDir, "decrypted.bin");
      const payload = randomBytes(1024 * 1024);
      await writeFile(plain, payload);
      const passphrase = "drill-passphrase-123456";
      const encStarted = performance.now();
      const enc = spawnSync(
        "openssl",
        ["enc", "-aes-256-cbc", "-pbkdf2", "-iter", "200000", "-salt", "-in", plain, "-out", encrypted, "-pass", "env:LLX_DRILL_PASSPHRASE"],
        { env: { ...process.env, LLX_DRILL_PASSPHRASE: passphrase }, encoding: "utf8" },
      );
      const dec = spawnSync(
        "openssl",
        ["enc", "-d", "-aes-256-cbc", "-pbkdf2", "-iter", "200000", "-in", encrypted, "-out", decrypted, "-pass", "env:LLX_DRILL_PASSPHRASE"],
        { env: { ...process.env, LLX_DRILL_PASSPHRASE: passphrase }, encoding: "utf8" },
      );
      const encMs = performance.now() - encStarted;
      const roundtrip = await readFile(decrypted).catch(() => Buffer.alloc(0));
      check(
        "备份加密层往返(1MB)",
        enc.status === 0 && dec.status === 0 && roundtrip.equals(payload),
        `AES-256-CBC/PBKDF2 加密+解密 ${encMs.toFixed(0)} ms，内容一致；注意 CBC 无完整性认证，完整性靠 .sha256 校验文件`,
      );
      await rm(backupDir, { recursive: true, force: true });
    }
  } finally {
    await rm(storageDir, { recursive: true, force: true });
  }

  console.log("## 性能测量（进程内 inject + 内存假库）\n");
  console.log("| 场景 | 请求数 | 成功(<300) | 状态分布 | p50 ms | p95 ms | max ms | 约 req/s |");
  console.log("|---|---:|---:|---|---:|---:|---:|---:|");
  for (const row of perfRows) {
    console.log(
      `| ${row.scenario} | ${row.n} | ${row.ok} | ${row.statuses} | ${row.p50ms} | ${row.p95ms} | ${row.maxMs} | ${row.perSecond} |`,
    );
  }
  console.log("\n## 安全不变量检查\n");
  for (const item of checks) {
    console.log(`- [${item.status}] ${item.name}：${item.detail}`);
  }
  const failed = checks.filter((item) => item.status === "FAIL");
  const warned = checks.filter((item) => item.status === "WARN");
  const skipped = checks.filter((item) => item.status === "SKIP");
  console.log(
    `\n汇总：PASS ${checks.filter((i) => i.status === "PASS").length}，WARN ${warned.length}，FAIL ${failed.length}，SKIP ${skipped.length}`,
  );
  if (failed.length) process.exitCode = 1;
}

await main();
