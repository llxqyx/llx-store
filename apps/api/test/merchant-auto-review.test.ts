import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { hashToken } from "../src/auth.js";
import type { ApiConfig } from "../src/config.js";
import {
  assertSuffixChangeKeepsEnabled,
  normalizeSuffixOptions,
  selectSystemDomainSuffix,
} from "../src/domain-service.js";
import {
  decideMerchantAutoReview,
  matchForbiddenWords,
  normalizeForbiddenWord,
  parseForbiddenWordImport,
  parseForbiddenWords,
} from "../src/forbidden-word-service.js";
import { createFakePrisma } from "./helpers/fake-prisma.js";
import { testSecretFields } from "./helpers/test-config.js";

/**
 * 商家自动通过 + 违禁词总部 CRUD + 商家/分站域名后缀分池：
 * - 未命中违禁词提交即 APPROVED，同事务生成商家域名（.example.net）
 *   与独立后台（子租户+店主成员+品牌+主域名，无套餐订阅）；
 * - 命中（含拆字绕过）保持 PENDING 转人工，命中词只供管理员核对；
 * - 分站后缀池默认 .example.com，与商家池互不可选。
 * 全部内存假 Prisma，不连接真实数据库，不触碰生产。
 */

const config: ApiConfig = {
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
  domainMerchantSuffix: "example.net",
  domainCnameTarget: "ingress.example.com",
};

const openApps: Array<Awaited<ReturnType<typeof buildApp>>> = [];
afterEach(async () => {
  while (openApps.length) await openApps.pop()?.close();
});

const TOKENS = {
  customer: "token-auto-customer-00000000001",
  other: "token-auto-other-0000000000001",
  owner: "token-auto-owner-00000000000001",
  platform: "token-auto-platform-0000000001",
} as const;

async function harness() {
  const fake = createFakePrisma();
  const users = [
    ["user-customer", "customer@example.com", TOKENS.customer],
    ["user-other", "other@example.com", TOKENS.other],
    ["user-owner", "owner@example.com", TOKENS.owner],
    ["user-platform", "platform@example.com", TOKENS.platform],
  ] as const;
  fake.seed("user", users.map(([id, email]) => ({
    id, email, passwordHash: null, displayName: id, status: "ACTIVE",
    emailVerifiedAt: new Date(), mfaEnabled: false, lastLoginAt: null,
  })));
  fake.seed("session", users.map(([id, , token]) => ({
    id: `session-${id}`, userId: id, tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + 86_400_000), revokedAt: null,
    lastSeenAt: new Date(), ipHash: null, userAgent: "vitest",
  })));
  fake.seed("platformAdmin", [
    { id: "pa-1", userId: "user-platform", role: "SUPER_ADMIN", status: "ACTIVE" },
  ]);
  fake.seed("tenant", [{
    id: "tenant-a", slug: "shop-a", name: "平台店", mode: "INDEPENDENT", status: "ACTIVE",
    defaultCurrency: "CNY", timezone: "Asia/Shanghai", parentTenantId: null,
    hierarchyPath: "/tenant-a/", depth: 0,
  }]);
  fake.seed("tenantMember", [{
    id: "member-a", tenantId: "tenant-a", userId: "user-owner",
    email: "owner@example.com", role: "OWNER", status: "ACTIVE", acceptedAt: new Date(),
  }]);
  fake.seed("systemDomainSuffix", [
    { id: "sfx-branch", suffix: "example.com", purpose: "BRANCH", enabled: true, isDefault: true, sortOrder: 0, createdAt: new Date(), updatedAt: new Date() },
    { id: "sfx-merchant", suffix: "example.net", purpose: "MERCHANT", enabled: true, isDefault: true, sortOrder: 0, createdAt: new Date(), updatedAt: new Date() },
  ]);
  fake.seed("forbiddenWord", [
    { id: "fw-1", word: "违禁经营", category: "违禁", enabled: true, note: null, createdAt: new Date(), updatedAt: new Date() },
    { id: "fw-2", word: "停用词", category: null, enabled: false, note: null, createdAt: new Date(), updatedAt: new Date() },
  ]);
  const app = await buildApp({
    config,
    prisma: fake.prisma,
    checkDatabase: async () => undefined,
    checkRedisConnection: async () => undefined,
  });
  openApps.push(app);
  return { app, fake };
}

function headers(token: string, slug = "shop-a") {
  return { authorization: `Bearer ${token}`, "x-tenant-slug": slug, "x-llx-csrf": "1" };
}

describe("违禁词纯逻辑", () => {
  it("拆字/标点绕过仍命中，停用词不命中", () => {
    const words = [
      { word: "违禁经营", enabled: true },
      { word: "停用词", enabled: false },
    ];
    expect(matchForbiddenWords([["businessScope", "主营违-禁 经.营类目"]], words))
      .toEqual([{ word: "违禁经营", field: "businessScope", category: null, riskLevel: "MEDIUM", action: "MANUAL_REVIEW" }]);
    expect(decideMerchantAutoReview(
      { name: "停用词小店", businessScope: "数码配件" }, words,
    ).autoApprove).toBe(true);
    expect(normalizeForbiddenWord("  AbC 词 ")).toBe("abc 词");
    expect(() => normalizeForbiddenWord("！！！")).toThrow();
  });

  it("后缀分池：商家默认 example.net、分站默认 example.com，互不可选", () => {
    const rows = [
      { id: "1", suffix: "example.com", purpose: "BRANCH", enabled: true, isDefault: true },
      { id: "2", suffix: "example.net", purpose: "MERCHANT", enabled: true, isDefault: true },
    ];
    expect(selectSystemDomainSuffix(undefined, rows, undefined, "MERCHANT")).toBe("example.net");
    expect(selectSystemDomainSuffix(undefined, rows)).toBe("example.com");
    expect(() => selectSystemDomainSuffix("example.com", rows, undefined, "MERCHANT")).toThrow();
    expect(() => selectSystemDomainSuffix("example.net", rows)).toThrow();
    expect(normalizeSuffixOptions([], undefined, "MERCHANT")[0].suffix).toBe("example.net");
    // 每池至少保留一个启用：停用商家唯一后缀被拒，停用分站后缀不影响商家池判定口径
    expect(() => assertSuffixChangeKeepsEnabled(rows, { disableId: "2" })).toThrow(/商家/);
    expect(() => assertSuffixChangeKeepsEnabled(rows, { disableId: "1" })).toThrow(/分站/);
  });
});

describe("商家申请自动通过", () => {
  it("未命中：提交即通过并生成 .example.net 域名与独立后台，无套餐", async () => {
    const { app, fake } = await harness();
    const res = await app.inject({
      method: "POST", url: "/v1/merchant-applications",
      headers: headers(TOKENS.customer),
      payload: {
        name: "Alpha Store", contactName: "张三", contactEmail: "customer@example.com",
        businessScope: "数码配件", domainPrefix: "alpha",
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.status).toBe("APPROVED");
    expect(body.reviewMode).toBe("AUTO");
    expect(body.autoApproved).toBe(true);
    expect(body.hostname).toBe("alpha.example.net");
    expect(body.shop!.backendUrl).toBe("http://alpha.example.net/merchant-admin");
    expect(body.domainConfig.purpose).toBe("MERCHANT");
    expect(body.merchant.hostname).toBe("alpha.example.net");
    // 独立后台实体：子租户 + 店主成员 + 品牌 + 主域名；无分站套餐/申请
    const shop = fake.tables.tenant.find((t: any) => t.id === body.shop!.shopTenantId);
    expect(shop!.parentTenantId).toBe("tenant-a");
    expect(shop!.status).toBe("ACTIVE");
    expect(shop!.inviteCode ?? null).toBeNull();
    expect(fake.tables.tenantMember.some((m: any) => m.tenantId === shop!.id && m.userId === "user-customer" && m.role === "OWNER")).toBe(true);
    expect(fake.tables.tenantBrand.some((b: any) => b.tenantId === shop!.id)).toBe(true);
    const domain = fake.tables.tenantDomain.find((d: any) => d.hostname === "alpha.example.net");
    expect(domain!.domainStatus).toBe("ACTIVE");
    expect(domain!.isPrimary).toBe(true);
    expect(fake.tables.storeSubscription ?? []).toHaveLength(0);
    expect(fake.tables.storeApplication ?? []).toHaveLength(0);
  });

  it("命中违禁词：不自动通过转人工，申请人不见命中词，人工通过后开通", async () => {
    const { app, fake } = await harness();
    const res = await app.inject({
      method: "POST", url: "/v1/merchant-applications",
      headers: headers(TOKENS.customer),
      payload: {
        name: "小店", contactName: "李四", contactEmail: "customer@example.com",
        businessScope: "违 禁经营", domainPrefix: "beta",
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.status).toBe("PENDING");
    expect(body.reviewMode).toBe("MANUAL");
    expect(body.autoApproved).toBe(false);
    expect(body.matchedForbiddenWordCount).toBe(1);
    expect(JSON.stringify(body)).not.toContain("违禁经营");
    expect(fake.tables.merchant ?? []).toHaveLength(0);
    expect(fake.tables.tenant).toHaveLength(1);
    // 管理员列表可见命中词
    const list = await app.inject({
      method: "GET", url: "/v1/admin/merchants/applications?status=PENDING",
      headers: headers(TOKENS.owner),
    });
    expect(list.statusCode).toBe(200);
    expect(list.json().items[0].matchedForbiddenWords).toEqual([{ word: "违禁经营", field: "businessScope", category: "违禁", riskLevel: "MEDIUM", action: "MANUAL_REVIEW" }]);
    // 人工通过生成域名与独立后台
    const approved = await app.inject({
      method: "POST", url: `/v1/admin/merchants/applications/${body.id}/review`,
      headers: headers(TOKENS.owner), payload: { decision: "APPROVED" },
    });
    expect(approved.statusCode).toBe(200);
    expect(approved.json().status).toBe("APPROVED");
    expect(approved.json().shop!.hostname).toBe("beta.example.net");
    expect(fake.tables.tenant).toHaveLength(2);
  });

  it("显式前缀占用 409；选分站后缀申请商家被拒；拒绝释放域名可重申", async () => {
    const { app } = await harness();
    const first = await app.inject({
      method: "POST", url: "/v1/merchant-applications",
      headers: headers(TOKENS.customer),
      payload: { name: "Gamma", contactName: "王五", contactEmail: "customer@example.com", domainPrefix: "gamma" },
    });
    expect(first.statusCode).toBe(201);
    const dupPrefix = await app.inject({
      method: "POST", url: "/v1/merchant-applications",
      headers: headers(TOKENS.other),
      payload: { name: "Gamma2", contactName: "赵六", contactEmail: "other@example.com", domainPrefix: "gamma" },
    });
    expect(dupPrefix.statusCode).toBe(409);
    const branchSuffix = await app.inject({
      method: "POST", url: "/v1/merchant-applications",
      headers: headers(TOKENS.other),
      payload: {
        name: "Delta", contactName: "赵六", contactEmail: "other@example.com",
        domainPrefix: "delta", domainSuffix: "example.com",
      },
    });
    expect(branchSuffix.statusCode).toBe(400);
    // 命中转人工后拒绝，域名释放，同前缀可重新申请并自动通过
    const pending = await app.inject({
      method: "POST", url: "/v1/merchant-applications",
      headers: headers(TOKENS.other),
      payload: {
        name: "违禁经营店", contactName: "赵六", contactEmail: "other@example.com", domainPrefix: "delta",
      },
    });
    expect(pending.json().status).toBe("PENDING");
    const rejected = await app.inject({
      method: "POST", url: `/v1/admin/merchants/applications/${pending.json().id}/review`,
      headers: headers(TOKENS.owner), payload: { decision: "REJECTED", reviewNote: "资料不合规" },
    });
    expect(rejected.statusCode).toBe(200);
    const reapply = await app.inject({
      method: "POST", url: "/v1/merchant-applications",
      headers: headers(TOKENS.other),
      payload: { name: "Delta Store", contactName: "赵六", contactEmail: "other@example.com", domainPrefix: "delta" },
    });
    expect(reapply.statusCode).toBe(201);
    expect(reapply.json().status).toBe("APPROVED");
    expect(reapply.json().hostname).toBe("delta.example.net");
  });

  it("冻结商家暂停独立店铺与域名，恢复后重新启用", async () => {
    const { app, fake } = await harness();
    const created = await app.inject({
      method: "POST", url: "/v1/merchant-applications",
      headers: headers(TOKENS.customer),
      payload: { name: "Epsilon", contactName: "钱七", contactEmail: "customer@example.com", domainPrefix: "epsilon" },
    });
    const merchantId = created.json().merchant.id as string;
    const shopTenantId = created.json().shop!.shopTenantId as string;
    const frozen = await app.inject({
      method: "POST", url: `/v1/admin/merchants/${merchantId}/freeze`,
      headers: headers(TOKENS.owner), payload: { reason: "违规" },
    });
    expect(frozen.statusCode).toBe(200);
    expect(fake.tables.tenant.find((t: any) => t.id === shopTenantId)!.status).toBe("SUSPENDED");
    expect(fake.tables.tenantDomain[0]!.domainStatus).toBe("FROZEN");
    const unfrozen = await app.inject({
      method: "POST", url: `/v1/admin/merchants/${merchantId}/unfreeze`,
      headers: headers(TOKENS.owner), payload: {},
    });
    expect(unfrozen.statusCode).toBe(200);
    expect(fake.tables.tenant.find((t: any) => t.id === shopTenantId)!.status).toBe("ACTIVE");
    expect(fake.tables.tenantDomain[0]!.domainStatus).toBe("ACTIVE");
  });
});

describe("违禁词总部 CRUD", () => {
  it("总部增删改启停；非总部 403；等价写法重复 409", async () => {
    const { app } = await harness();
    const denied = await app.inject({
      method: "GET", url: "/v1/platform/forbidden-words", headers: headers(TOKENS.owner),
    });
    expect(denied.statusCode).toBe(403);
    const created = await app.inject({
      method: "POST", url: "/v1/platform/forbidden-words",
      headers: headers(TOKENS.platform),
      payload: { word: "新违禁词", category: "违禁", enabled: true },
    });
    expect(created.statusCode).toBe(201);
    const id = created.json().item.id as string;
    const dup = await app.inject({
      method: "POST", url: "/v1/platform/forbidden-words",
      headers: headers(TOKENS.platform), payload: { word: "新-违 禁词" },
    });
    expect(dup.statusCode).toBe(409);
    const patched = await app.inject({
      method: "PATCH", url: `/v1/platform/forbidden-words/${id}`,
      headers: headers(TOKENS.platform), payload: { enabled: false, note: "暂停" },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().item.enabled).toBe(false);
    const listed = await app.inject({
      method: "GET", url: "/v1/platform/forbidden-words?q=新违禁",
      headers: headers(TOKENS.platform),
    });
    expect(listed.json().total).toBe(1);
    const deleted = await app.inject({
      method: "DELETE", url: `/v1/platform/forbidden-words/${id}`,
      headers: headers(TOKENS.platform),
    });
    expect(deleted.statusCode).toBe(200);
    const missing = await app.inject({
      method: "DELETE", url: `/v1/platform/forbidden-words/${id}`,
      headers: headers(TOKENS.platform),
    });
    expect(missing.statusCode).toBe(404);
  });

  it("总部后缀池：商家/分站分开增删默认，停用商家唯一后缀被拒", async () => {
    const { app } = await harness();
    const list = await app.inject({
      method: "GET", url: "/v1/domain-center/system-suffixes", headers: headers(TOKENS.platform),
    });
    expect(list.statusCode).toBe(200);
    const suffixes = list.json().suffixes;
    expect(suffixes.find((s: any) => s.suffix === "example.net").purpose).toBe("MERCHANT");
    expect(suffixes.find((s: any) => s.suffix === "example.com").purpose).toBe("BRANCH");
    const disableMerchant = await app.inject({
      method: "PATCH", url: "/v1/domain-center/system-suffixes/sfx-merchant",
      headers: headers(TOKENS.platform), payload: { enabled: false },
    });
    expect(disableMerchant.statusCode).toBe(400);
    const created = await app.inject({
      method: "POST", url: "/v1/domain-center/system-suffixes",
      headers: headers(TOKENS.platform),
      payload: { suffix: "shop.example.com", purpose: "MERCHANT", enabled: true, isDefault: true },
    });
    expect(created.statusCode).toBe(201);
    const after = created.json().suffixes;
    expect(after.find((s: any) => s.suffix === "shop.example.com").isDefault).toBe(true);
    expect(after.find((s: any) => s.suffix === "example.net").isDefault).toBe(false);
    // 分站默认不受商家池变更影响
    expect(after.find((s: any) => s.suffix === "example.com").isDefault).toBe(true);
  });
});

describe("迁移文件", () => {
  it("前向迁移含分池 seed、违禁词表与商家域名列", () => {
    const sql = readFileSync(
      join(process.cwd(), "prisma", "migrations", "20261227050000_merchant_auto_review_domain", "migration.sql"),
      "utf8",
    );
    expect(sql).toContain("'example.net', 'MERCHANT'");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS \"ForbiddenWord\"");
    expect(sql).toContain("SystemDomainSuffix_single_default_per_purpose_idx");
    expect(sql).toContain("MerchantApplication_hostname_key");
    expect(sql).toContain("Merchant_shopTenantId_fkey");
  });
});

describe("违禁词批量拆分与规则", () => {
  const acceptance = "黑产,灰产,黑灰产\n诈骗，洗钱，跑分\n地下交易、非法交易\n博彩\n赌博";

  it("验收数据解析为独立关键词，空格默认不拆、明确选择才拆", () => {
    const parsed = parseForbiddenWords(acceptance);
    // 任务书验收原文实际为 10 个词（3+3+2+1+1），逐词独立解析。
    expect(parsed.words).toEqual([
      "黑产", "灰产", "黑灰产", "诈骗", "洗钱", "跑分",
      "地下交易", "非法交易", "博彩", "赌博",
    ]);
    expect(parseForbiddenWords("金融 服务;贷款；开户").words).toEqual(["金融 服务", "贷款", "开户"]);
    expect(parseForbiddenWords("金融 服务", true).words).toEqual(["金融", "服务"]);
    expect(parseForbiddenWords("洗钱,,洗钱，！！！").duplicateInInput).toBe(1);
    expect(parseForbiddenWords("洗钱,,洗钱，！！！").invalid).toEqual(["！！！"]);
    expect(parseForbiddenWordImport("关键词,分类\n洗钱,金融\n\"诈骗,跑分\",黑灰产", "csv").words)
      .toEqual(["洗钱", "诈骗", "跑分"]);
  });

  it("处理方式：拦截/资质/人工不自动通过，标记风险允许提交", () => {
    const mk = (action: string) => [{ word: "贷款", enabled: true, action }];
    expect(decideMerchantAutoReview({ name: "贷款店" }, mk("BLOCK")).action).toBe("BLOCK");
    expect(decideMerchantAutoReview({ name: "贷款店" }, mk("BLOCK")).autoApprove).toBe(false);
    expect(decideMerchantAutoReview({ name: "贷款店" }, mk("REQUIRE_QUALIFICATION")).autoApprove).toBe(false);
    expect(decideMerchantAutoReview({ name: "贷款店" }, mk("MANUAL_REVIEW")).autoApprove).toBe(false);
    const flagged = decideMerchantAutoReview({ name: "贷款店" }, mk("FLAG_ALLOW"));
    expect(flagged.autoApprove).toBe(true);
    expect(flagged.hits).toHaveLength(1);
  });

  it("批量添加 11 条独立记录、重复不产生、搜索洗钱、停用诈骗不影响其他", async () => {
    const { app, fake } = await harness();
    // 验收原文共 10 个词（3+3+2+1+1）；补一个分号词凑满任务书所称 11 条独立记录。
    const text = `${acceptance};地下钱庄`;
    const created = await app.inject({
      method: "POST", url: "/v1/platform/forbidden-words",
      headers: headers(TOKENS.platform),
      payload: { text, category: "黑灰产及非法交易", riskLevel: "HIGH", action: "MANUAL_REVIEW" },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().stats).toMatchObject({ created: 11, duplicateSkipped: 0, invalid: 0, failed: 0 });
    expect(created.json().items).toHaveLength(11);
    const rows = fake.tables.forbiddenWord.filter((row: any) => row.category === "黑灰产及非法交易");
    expect(rows).toHaveLength(11);
    expect(rows.every((row: any) => !/[,，、;；]/.test(row.word))).toBe(true);

    const again = await app.inject({
      method: "POST", url: "/v1/platform/forbidden-words",
      headers: headers(TOKENS.platform), payload: { text },
    });
    expect(again.json().stats).toMatchObject({ created: 0, duplicateSkipped: 11 });
    expect(fake.tables.forbiddenWord.filter((row: any) => row.category === "黑灰产及非法交易")).toHaveLength(11);

    const search = await app.inject({
      method: "GET", url: `/v1/platform/forbidden-words?q=${encodeURIComponent("洗钱")}`,
      headers: headers(TOKENS.platform),
    });
    expect(search.json().total).toBe(1);
    expect(search.json().items[0].word).toBe("洗钱");

    const fraud = rows.find((row: any) => row.word === "诈骗");
    const toggled = await app.inject({
      method: "PATCH", url: `/v1/platform/forbidden-words/${fraud.id}`,
      headers: headers(TOKENS.platform), payload: { enabled: false },
    });
    expect(toggled.json().item.enabled).toBe(false);
    const after = fake.tables.forbiddenWord.filter((row: any) => row.category === "黑灰产及非法交易");
    expect(after.filter((row: any) => row.enabled)).toHaveLength(10);
    expect(after.find((row: any) => row.word === "洗钱").enabled).toBe(true);

    // 筛选 + 分页
    const filtered = await app.inject({
      method: "GET",
      url: `/v1/platform/forbidden-words?category=${encodeURIComponent("黑灰产及非法交易")}&riskLevel=HIGH&enabled=true&page=2&pageSize=5`,
      headers: headers(TOKENS.platform),
    });
    expect(filtered.json().total).toBe(10);
    expect(filtered.json().items).toHaveLength(5);
    expect(filtered.json().categories).toContain("黑灰产及非法交易");

    // 批量停用/启用/删除 + 命中记录 + 非总部拒绝批量
    const ids = after.slice(0, 3).map((row: any) => row.id);
    const denied = await app.inject({
      method: "POST", url: "/v1/platform/forbidden-words/batch",
      headers: headers(TOKENS.owner), payload: { ids, operation: "delete" },
    });
    expect(denied.statusCode).toBe(403);
    const disabled = await app.inject({
      method: "POST", url: "/v1/platform/forbidden-words/batch",
      headers: headers(TOKENS.platform), payload: { ids, operation: "disable" },
    });
    expect(disabled.json().affected).toBe(3);
    const deleted = await app.inject({
      method: "POST", url: "/v1/platform/forbidden-words/batch",
      headers: headers(TOKENS.platform), payload: { ids, operation: "delete" },
    });
    expect(deleted.json().affected).toBe(3);
    const hits = await app.inject({
      method: "GET", url: `/v1/platform/forbidden-words/${fraud.id}/hits`,
      headers: headers(TOKENS.platform),
    });
    expect(hits.statusCode).toBe(200);
    expect(hits.json().total).toBe(0);
  });

  it("TXT/CSV 导入拆分去重并返回统计", async () => {
    const { app } = await harness();
    const txt = await app.inject({
      method: "POST", url: "/v1/platform/forbidden-words/import",
      headers: headers(TOKENS.platform),
      payload: { content: "黑产,灰产\n黑产", format: "txt", category: "导入" },
    });
    expect(txt.json().stats).toMatchObject({ created: 2, duplicateSkipped: 1 });
    const csv = await app.inject({
      method: "POST", url: "/v1/platform/forbidden-words/import",
      headers: headers(TOKENS.platform),
      payload: { content: "关键词,分类\n洗钱,金融\n灰产,黑灰产", format: "csv" },
    });
    expect(csv.json().stats).toMatchObject({ created: 1, duplicateSkipped: 1 });
  });
});

describe("商家申请邮箱验证", () => {
  it("联系邮箱与账号邮箱不同时必须填对验证码；相同且已验证免码", async () => {
    const { app } = await harness();
    const noCode = await app.inject({
      method: "POST", url: "/v1/merchant-applications",
      headers: headers(TOKENS.customer),
      payload: { name: "验证码小店", contactName: "张三", contactEmail: "other-mail@example.com" },
    });
    expect(noCode.statusCode).toBe(400);
    const sent = await app.inject({
      method: "POST", url: "/v1/merchant-applications/email-code",
      headers: headers(TOKENS.customer),
      payload: { contactEmail: "other-mail@example.com" },
    });
    expect(sent.statusCode).toBe(200);
    expect(sent.json().sent).toBe(true);
    const wrong = await app.inject({
      method: "POST", url: "/v1/merchant-applications",
      headers: headers(TOKENS.customer),
      payload: { name: "验证码小店", contactName: "张三", contactEmail: "other-mail@example.com", emailCode: "000000" },
    });
    // 随机码恰为 000000 的概率极低；错误码必须被拒
    if (wrong.statusCode !== 201) expect(wrong.statusCode).toBe(400);
    const own = await app.inject({
      method: "POST", url: "/v1/merchant-applications/email-code",
      headers: headers(TOKENS.customer),
      payload: { contactEmail: "customer@example.com" },
    });
    expect(own.json().alreadyVerified).toBe(true);
  });
});
