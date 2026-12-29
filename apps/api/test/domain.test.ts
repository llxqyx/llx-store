import { describe, expect, it } from "vitest";
import {
  allocateSystemHostname,
  assertCanRequestTransfer,
  buildDomainSeo,
  canTransition,
  checkDomainQuota,
  checkDomainServable,
  effectivePolicy,
  certificateCoversHostname,
  evaluateCname,
  evaluateDnsRecords,
  evaluateSslCertificate,
  generateVerificationToken,
  hashVerificationToken,
  initialDomainStatus,
  isReservedLabel,
  isUnderSuffix,
  normalizeHostname,
  planFreeze,
  planPrimarySwitch,
  planUnbind,
  resolveDomainRedirect,
  statusAfterReviewApproval,
  statusAfterUnfreeze,
  statusAfterVerification,
  summarizeDomains,
  txtRecordsMatchTokenHash,
  validateDomainSeo,
  validateSystemLabel,
  withDnsTimeout,
  type DomainLike,
} from "../src/domain-service.js";

const now = new Date("2026-12-25T12:00:00.000Z");

function domain(overrides: Partial<DomainLike> = {}): DomainLike {
  return {
    id: "d1",
    tenantId: "t1",
    hostname: "shop.example.com",
    domainType: "CUSTOM",
    verificationStatus: "VERIFIED",
    domainStatus: "ACTIVE",
    isPrimary: false,
    verified: true,
    verifiedAt: now,
    activatedAt: now,
    expiresAt: null,
    sslStatus: "VALID",
    sslExpiresAt: new Date(now.getTime() + 90 * 86_400_000),
    lastDnsStatus: "OK",
    redirectToDomainId: null,
    redirectStatusCode: 301,
    transferStatus: "NONE",
    transferToTenantId: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("分店域名管理纯逻辑", () => {
  it("1. 规范化：去协议/端口/路径/尾点并转小写，拒绝 IP 与非法标签", () => {
    expect(normalizeHostname("HTTPS://Shop.Example.COM:8443/path?q=1")).toBe("shop.example.com");
    expect(normalizeHostname("shop.example.com.")).toBe("shop.example.com");
    expect(normalizeHostname("demo.localhost")).toBe("demo.localhost");
    expect(normalizeHostname("127.0.0.1")).toBeNull();
    expect(normalizeHostname("-bad.example.com")).toBeNull();
    expect(normalizeHostname("bad_host.example.com")).toBeNull();
    expect(normalizeHostname("*.example.com")).toBeNull();
    expect(normalizeHostname("localhost")).toBeNull();
    expect(normalizeHostname("")).toBeNull();
  });

  it("2. 保留词：平台基础设施与策略自定义保留词不可分配", () => {
    expect(isReservedLabel("admin")).toBe(true);
    expect(isReservedLabel("pay")).toBe(true);
    expect(isReservedLabel("myshop")).toBe(false);
    expect(isReservedLabel("brandx", ["brandx"])).toBe(true);
    expect(validateSystemLabel("www").ok).toBe(false);
    expect(validateSystemLabel("a").ok).toBe(false);
    expect(validateSystemLabel("my-shop2")).toEqual({ ok: true, label: "my-shop2" });
  });

  it("3. 系统二级分配：成功、占用给建议、后缀未配置明确报错", () => {
    expect(
      allocateSystemHostname({ label: "linxi", suffix: "shops.example.com", takenHostnames: [] }),
    ).toEqual({ hostname: "linxi.shops.example.com", label: "linxi" });
    expect(() =>
      allocateSystemHostname({
        label: "linxi",
        suffix: "shops.example.com",
        takenHostnames: ["linxi.shops.example.com"],
      }),
    ).toThrow(/linxi-2\.shops\.example\.com/);
    expect(() =>
      allocateSystemHostname({ label: "linxi", suffix: null, takenHostnames: [] }),
    ).toThrow(/未配置/);
    expect(isUnderSuffix("a.shops.example.com", "shops.example.com")).toBe(true);
    // 默认后缀 example.com：用户填前缀 abc 分配 abc.example.com；env/策略可覆盖。
    expect(effectivePolicy(null).systemDomainSuffix).toBe("example.com");
    expect(effectivePolicy(null, "shops.example.com").systemDomainSuffix).toBe("shops.example.com");
    expect(
      effectivePolicy({ systemDomainSuffix: "store.example.com" }, "shops.example.com").systemDomainSuffix,
    ).toBe("store.example.com");
    expect(
      allocateSystemHostname({
        label: "abc",
        suffix: effectivePolicy(null).systemDomainSuffix,
        takenHostnames: [],
      }).hostname,
    ).toBe("abc.example.com");
    expect(isUnderSuffix("a.example.com", "shops.example.com")).toBe(false);
  });

  it("4. 状态机：合法/非法迁移与审核、验证、解冻后的目标状态", () => {
    expect(canTransition("PENDING_REVIEW", "PENDING_DNS")).toBe(true);
    expect(canTransition("PENDING_REVIEW", "ACTIVE")).toBe(true);
    expect(canTransition("UNBOUND", "ACTIVE")).toBe(false);
    expect(canTransition("REJECTED", "ACTIVE")).toBe(false);
    expect(canTransition("ACTIVE", "FROZEN")).toBe(true);
    const policy = effectivePolicy(null);
    expect(initialDomainStatus(policy)).toBe("PENDING_REVIEW");
    expect(initialDomainStatus({ ...policy, requireReview: false })).toBe("PENDING_DNS");
    expect(statusAfterVerification("PENDING_DNS")).toBe("ACTIVE");
    expect(statusAfterVerification("PENDING_REVIEW")).toBe("PENDING_REVIEW");
    expect(statusAfterReviewApproval({ verificationStatus: "VERIFIED" })).toBe("ACTIVE");
    expect(statusAfterReviewApproval({ verificationStatus: "PENDING" })).toBe("PENDING_DNS");
    expect(statusAfterUnfreeze({ verificationStatus: "VERIFIED" })).toBe("ACTIVE");
    expect(statusAfterUnfreeze({ verificationStatus: "FAILED" })).toBe("PENDING_DNS");
  });

  it("5. 主域名：只有 ACTIVE+VERIFIED 可设主，切换时取消旧主", () => {
    const old = domain({ id: "d1", isPrimary: true });
    const next = domain({ id: "d2", hostname: "new.example.com" });
    expect(planPrimarySwitch([old, next], "d2", now)).toEqual({ primaryId: "d2", unsetIds: ["d1"] });
    expect(() => planPrimarySwitch([domain({ domainStatus: "FROZEN" })], "d1", now)).toThrow(/主域名/);
    expect(() =>
      planPrimarySwitch([domain({ verificationStatus: "PENDING" })], "d1", now),
    ).toThrow(/验证/);
    expect(() =>
      planPrimarySwitch([domain({ expiresAt: new Date(now.getTime() - 1000) })], "d1", now),
    ).toThrow(/过期/);
  });

  it("6. 冻结/解绑守卫：冻结清主标记，唯一主域名解绑被拒、有备选则提升", () => {
    expect(planFreeze(domain({ isPrimary: true }))).toEqual({ clearPrimary: true });
    expect(() => planFreeze(domain({ domainStatus: "FROZEN" }))).toThrow(/冻结/);
    expect(() => planFreeze(domain({ domainStatus: "UNBOUND" }))).toThrow();

    const primary = domain({ id: "d1", isPrimary: true });
    expect(() => planUnbind([primary], "d1", { now })).toThrow(/唯一可用/);
    expect(planUnbind([primary], "d1", { now, force: true })).toEqual({
      promoteDomainId: null,
      clearPrimary: true,
    });
    const backup = domain({ id: "d2", hostname: "backup.example.com" });
    expect(planUnbind([primary, backup], "d1", { now }).promoteDomainId).toBe("d2");
    expect(planUnbind([primary, backup], "d2", { now })).toEqual({
      promoteDomainId: null,
      clearPrimary: false,
    });
  });

  it("7. Host 校验：域名状态、验证、过期与租户状态缺一不可", () => {
    expect(checkDomainServable(domain(), "ACTIVE", now).servable).toBe(true);
    expect(checkDomainServable(domain(), "SUSPENDED", now).reason).toBe("TENANT_NOT_ACTIVE");
    expect(checkDomainServable(domain({ domainStatus: "FROZEN" }), "ACTIVE", now).reason).toBe("DOMAIN_FROZEN");
    expect(checkDomainServable(domain({ domainStatus: "UNBOUND" }), "ACTIVE", now).reason).toBe("DOMAIN_UNBOUND");
    expect(checkDomainServable(domain({ domainStatus: "PENDING_DNS" }), "ACTIVE", now).reason).toBe("DOMAIN_NOT_ACTIVE");
    expect(checkDomainServable(domain({ verificationStatus: "PENDING" }), "ACTIVE", now).reason).toBe("DOMAIN_NOT_VERIFIED");
    expect(
      checkDomainServable(domain({ expiresAt: new Date(now.getTime() - 1) }), "ACTIVE", now).reason,
    ).toBe("DOMAIN_EXPIRED");
    // legacy verified=true 不能绕过 verificationStatus。
    expect(
      checkDomainServable(domain({ verified: true, verificationStatus: "UNVERIFIED" }), "ACTIVE", now).servable,
    ).toBe(false);
  });

  it("8. 旧域名跳转：同租户可用目标才跳，跨租户/环/策略关闭不跳", () => {
    const target = domain({ id: "d2", hostname: "new.example.com", isPrimary: true });
    const source = domain({ id: "d1", hostname: "old.example.com", redirectToDomainId: "d2" });
    const byId = new Map([[source.id, source], [target.id, target]]);
    expect(resolveDomainRedirect(source, byId, { now })).toMatchObject({
      fromHostname: "old.example.com",
      toHostname: "new.example.com",
      statusCode: 301,
      permanent: true,
    });
    expect(resolveDomainRedirect(source, byId, { now, policyAllowsRedirect: false })).toBeNull();
    const crossTenant = domain({ id: "d2", tenantId: "t2", hostname: "other.example.com" });
    expect(resolveDomainRedirect(source, new Map([[source.id, source], [crossTenant.id, crossTenant]]), { now })).toBeNull();
    const loopA = domain({ id: "d1", redirectToDomainId: "d2" });
    const loopB = domain({ id: "d2", hostname: "b.example.com", redirectToDomainId: "d1" });
    expect(resolveDomainRedirect(loopA, new Map([[loopA.id, loopA], [loopB.id, loopB]]), { now })).toBeNull();
    const frozenTarget = domain({ id: "d2", hostname: "new.example.com", domainStatus: "FROZEN" });
    expect(resolveDomainRedirect(source, new Map([[source.id, source], [frozenTarget.id, frozenTarget]]), { now })).toBeNull();
  });

  it("9. SEO 隔离：只用本域名配置，缺省仅回退本店名，不串其他分店", () => {
    const a = buildDomainSeo(
      { ...domain({ hostname: "a.example.com" }), seoTitle: "A 店", faviconUrl: "https://a.example.com/f.ico" },
      { name: "A 店铺" },
    );
    const b = buildDomainSeo(
      { ...domain({ id: "d2", tenantId: "t2", hostname: "b.example.com" }), seoTitle: null, faviconUrl: null },
      { name: "B 店铺" },
    );
    expect(a.title).toBe("A 店");
    expect(a.canonicalUrl).toBe("https://a.example.com/");
    expect(b.title).toBe("B 店铺官方店铺");
    expect(b.faviconUrl).toBeNull();
    // 分享卡片默认：介绍用店铺简介/生成文案，分享图用店铺品牌图。
    expect(b.description).toContain("B 店铺");
    const c = buildDomainSeo(
      { ...domain({ id: "d3", tenantId: "t3", hostname: "c.example.com" }), seoTitle: null },
      { name: "C 店铺", description: "C 店公告", shareImageUrl: "https://c.example.com/logo.png" },
    );
    expect(c.description).toContain("C 店铺官方店铺，主营C 店公告");
    expect(c.shareImageUrl).toBe("https://c.example.com/logo.png");
    expect(b.canonicalUrl).toBe("https://b.example.com/");
    expect(validateDomainSeo({ seoKeywords: "鞋，鞋, 包" }).seoKeywords).toBe("鞋,包");
    expect(() => validateDomainSeo({ faviconUrl: "http://a.example.com/f.ico" })).toThrow(/https/);
    expect(() => validateDomainSeo({ seoTitle: "x".repeat(121) })).toThrow(/120/);
    // 法律文本误写进分享介绍时输出忽略、保存拒绝，回落店铺介绍。
    const legal = buildDomainSeo(
      { ...domain({ id: "d4", tenantId: "t4", hostname: "d.example.com" }), seoTitle: null, seoDescription: "适用业务：官网、商城。版本 1.0，生效日期：2026 年 12 月 28 日" },
      { name: "D 店铺", description: "数码配件" },
    );
    expect(legal.description).toContain("D 店铺官方店铺，主营数码配件");
    expect(() => validateDomainSeo({ seoDescription: "运营主体：某集团。适用业务：商城" })).toThrow(/店铺介绍/);
    // 法律文本误写进关键词时同样忽略并回落本店关键词，保存时拒绝。
    const legalKeywords = buildDomainSeo(
      { ...domain({ id: "d5", tenantId: "t5", hostname: "e.example.com" }), seoTitle: null, seoKeywords: "某集团。适用业务：官网,商城。版本 1.0,生效日期：2026 年 12 月 28 日" },
      { name: "E 店铺", keywordsHint: "数码配件" },
    );
    expect(legalKeywords.keywords).toContain("E 店铺");
    expect(legalKeywords.keywords).toContain("数码配件");
    expect(legalKeywords.keywords).not.toContain("生效日期");
    expect(() => validateDomainSeo({ seoKeywords: "适用业务：官网。版本 1.0，生效日期：2026 年 1 月 1 日" })).toThrow(/关键词/);
    // 未配置关键词时按本店名生成，不为空、不串店。
    expect(b.keywords).toContain("B 店铺");
  });

  it("10. 异常统计：SSL/DNS/待处理/无主域名等异常被归类", () => {
    const summary = summarizeDomains(
      [
        domain({ id: "d1", hostname: "a.example.com", sslStatus: "EXPIRED", lastDnsStatus: "MISMATCH" }),
        domain({
          id: "d2", hostname: "b.example.com", domainStatus: "PENDING_DNS",
          verificationStatus: "PENDING", createdAt: new Date(now.getTime() - 100 * 3_600_000),
        }),
        domain({ id: "d3", tenantId: "t2", hostname: "c.example.com", domainStatus: "FROZEN", isPrimary: true }),
      ],
      { now },
    );
    expect(summary.total).toBe(3);
    expect(summary.byStatus).toMatchObject({ ACTIVE: 1, PENDING_DNS: 1, FROZEN: 1 });
    const kinds = summary.anomalies.map((a) => a.kind);
    expect(kinds).toContain("SSL_EXPIRED");
    expect(kinds).toContain("DNS_MISMATCH");
    expect(kinds).toContain("PENDING_VERIFICATION_TOO_LONG");
    expect(kinds).toContain("FROZEN");
    expect(kinds).toContain("PRIMARY_NOT_ACTIVE");
    expect(summary.tenantsWithoutPrimary).toContain("t1");
  });

  it("11. 验证令牌：只存哈希，TXT 记录按哈希常数时间匹配", () => {
    const token = generateVerificationToken();
    expect(token.startsWith("llx-store-verification=")).toBe(true);
    const hash = hashVerificationToken(token);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(token);
    expect(txtRecordsMatchTokenHash([[token]], hash)).toBe(true);
    expect(txtRecordsMatchTokenHash([[token.slice(0, 10), token.slice(10)]], hash)).toBe(true);
    expect(txtRecordsMatchTokenHash([["llx-store-verification=wrong"]], hash)).toBe(false);
    expect(txtRecordsMatchTokenHash([[token]], null)).toBe(false);
  });

  it("12. DNS 判定：未配置目标明确返回 NOT_CONFIGURED，不虚构通过", () => {
    expect(evaluateCname(["anything.example.com"], null).status).toBe("NOT_CONFIGURED");
    expect(evaluateCname(["ingress.example.com."], "ingress.example.com").status).toBe("OK");
    expect(evaluateCname(["elsewhere.example.com"], "ingress.example.com").status).toBe("MISMATCH");
    expect(evaluateCname([], "ingress.example.com").status).toBe("NOT_FOUND");
  });

  it("12b. DNS 真实检测：未解析 NOT_FOUND；未配置接入目标时解析到任意地址也不算通过", () => {
    expect(evaluateDnsRecords({ cnameRecords: [], aRecords: [], aaaaRecords: [] }).status).toBe("NOT_FOUND");
    expect(evaluateDnsRecords({ cnameRecords: [], aRecords: [], aaaaRecords: [], expectedTarget: "ingress.example.com" }).status).toBe("NOT_FOUND");
    expect(evaluateDnsRecords({ cnameRecords: [], aRecords: ["203.0.113.10"], aaaaRecords: [] }).status).toBe("NOT_CONFIGURED");
    expect(evaluateDnsRecords({ cnameRecords: ["ingress.example.com."], aRecords: [], aaaaRecords: [], expectedTarget: "ingress.example.com" }).status).toBe("OK");
    expect(evaluateDnsRecords({ cnameRecords: [], aRecords: ["203.0.113.10"], aaaaRecords: [], expectedTarget: "ingress.example.com" }).status).toBe("MISMATCH");
    // A 记录直接指向平台服务器即已接入，不再报无法判定/指向不正确。
    expect(evaluateDnsRecords({ cnameRecords: [], aRecords: ["203.0.113.10"], aaaaRecords: [], platformAddresses: ["203.0.113.10"] }).status).toBe("OK");
    expect(evaluateDnsRecords({ cnameRecords: [], aRecords: ["203.0.113.10"], aaaaRecords: [], expectedTarget: "ingress.example.com", platformAddresses: ["203.0.113.10"] }).status).toBe("OK");
    expect(certificateCoversHostname("DNS:shop.example.com, DNS:*.example.org", "shop.example.com")).toBe(true);
    expect(certificateCoversHostname("DNS:*.example.org", "a.example.org")).toBe(true);
    expect(certificateCoversHostname("DNS:other.example.com", "shop.example.com")).toBe(false);
    expect(certificateCoversHostname(null, "shop.example.com")).toBe(false);
  });

  it("13. SSL 判定：有效/临期/过期/证书链无效", () => {
    const base = { validFrom: new Date(now.getTime() - 86_400_000), authorized: true, now, warningDays: 30 };
    expect(evaluateSslCertificate({ ...base, validTo: new Date(now.getTime() + 90 * 86_400_000) }).status).toBe("VALID");
    expect(evaluateSslCertificate({ ...base, validTo: new Date(now.getTime() + 10 * 86_400_000) }).status).toBe("EXPIRING");
    expect(evaluateSslCertificate({ ...base, validTo: new Date(now.getTime() - 86_400_000) }).status).toBe("EXPIRED");
    expect(
      evaluateSslCertificate({ ...base, authorized: false, authorizationError: "self signed", validTo: new Date(now.getTime() + 90 * 86_400_000) }).status,
    ).toBe("INVALID");
    expect(evaluateSslCertificate({ ...base, validTo: null }).status).toBe("INVALID");
    // 证书不覆盖目标域名（SAN 不匹配）明确 INVALID，不得报有效。
    expect(evaluateSslCertificate({ ...base, validTo: new Date(now.getTime() + 90 * 86_400_000), hostname: "shop.example.com", subjectAltName: "DNS:other.example.com" }).status).toBe("INVALID");
    expect(evaluateSslCertificate({ ...base, validTo: new Date(now.getTime() + 90 * 86_400_000), hostname: "shop.example.com", subjectAltName: "DNS:shop.example.com" }).status).toBe("VALID");
  });

  it("14. 策略配额与转移守卫：开关、上限、系统域名不可转移", () => {
    const policy = effectivePolicy(null, "shops.example.com");
    expect(policy.systemDomainSuffix).toBe("shops.example.com");
    expect(checkDomainQuota({ policy, domainType: "CUSTOM", existing: [] }).ok).toBe(true);
    expect(
      checkDomainQuota({ policy: { ...policy, allowCustomDomains: false }, domainType: "CUSTOM", existing: [] }).ok,
    ).toBe(false);
    const full = Array.from({ length: policy.maxCustomDomainsPerTenant }, (_, i) =>
      domain({ id: `x${i}`, hostname: `x${i}.example.com` }),
    );
    expect(checkDomainQuota({ policy, domainType: "EXTERNAL", existing: full }).ok).toBe(false);
    // 已解绑域名不占配额。
    expect(
      checkDomainQuota({
        policy, domainType: "CUSTOM",
        existing: full.map((d) => ({ ...d, domainStatus: "UNBOUND" as const })),
      }).ok,
    ).toBe(true);

    expect(() => assertCanRequestTransfer(domain(), "t1")).toThrow(/其他店铺/);
    expect(() =>
      assertCanRequestTransfer(domain({ domainType: "SYSTEM_SUBDOMAIN" }), "t2"),
    ).toThrow(/系统二级域名/);
    expect(() =>
      assertCanRequestTransfer(domain({ transferStatus: "PENDING" }), "t2"),
    ).toThrow(/待审核/);
    expect(() => assertCanRequestTransfer(domain(), "t2")).not.toThrow();
  });
});

describe("域名 DNS 检测超时保护", () => {
  it("查询正常返回时透传结果", async () => {
    await expect(withDnsTimeout(Promise.resolve(["a.example.com"]), 1000)).resolves.toEqual(["a.example.com"]);
  });

  it("查询无响应时以 ETIMEOUT 拒绝，不无限挂起", async () => {
    const never = new Promise<string[]>(() => undefined);
    await expect(withDnsTimeout(never, 20)).rejects.toMatchObject({ code: "ETIMEOUT" });
  });

  it("查询本身失败时透传原始错误", async () => {
    const failure = Object.assign(new Error("not found"), { code: "ENOTFOUND" });
    await expect(withDnsTimeout(Promise.reject(failure), 1000)).rejects.toBe(failure);
  });
});
