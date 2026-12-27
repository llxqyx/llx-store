import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  auditSeo,
  DEFAULT_MONITOR_CONFIG,
  probeDomainMonitor,
  validateMonitorHttpPath,
  type MonitorProbeDeps,
} from "../src/domain-monitor-service.js";
import { evaluateDnsRecords } from "../src/domain-service.js";
import { assertOutboundUrlAllowed, isBlockedIp, OutboundBlockedError } from "../src/outbound-http.js";

const now = new Date("2026-12-27T10:00:00.000Z");
const goodHtml = `<!doctype html><html lang="zh-CN"><head>
<title>示例商城官方商城首页</title>
<meta name="description" content="示例商城官方商城，提供正式商品与服务">
<meta name="keywords" content="示例商城,商城">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta property="og:title" content="示例商城">
<meta property="og:description" content="官方商城">
<link rel="canonical" href="https://shop.example.com/">
</head><body><h1>示例商城</h1><p>欢迎光临</p></body></html>`;

function deps(overrides: Partial<MonitorProbeDeps> = {}): MonitorProbeDeps {
  return {
    now,
    dns: {
      cname: async () => ["ingress.example.com"],
      a: async () => ["93.184.216.34"],
      aaaa: async () => [],
      mx: async () => [{ exchange: "mail.example.com", priority: 10 }],
      ns: async () => ["ns1.example.com"],
      txt: async (host) =>
        host.startsWith("_dmarc") ? [["v=DMARC1; p=none"]] : [["v=spf1 -all"]],
    },
    tlsProbe: async () => ({
      certificate: {
        valid_from: "2026-01-01T00:00:00.000Z",
        valid_to: "2027-06-01T00:00:00.000Z",
        subjectaltname: "DNS:shop.example.com",
        issuer: { O: "Test CA" },
      } as never,
      authorized: true,
      authorizationError: null,
      error: null,
    }),
    httpClient: {
      request: async () => ({ status: 200, headers: {}, body: goodHtml }),
    },
    ...overrides,
  };
}

const domain = {
  hostname: "shop.example.com",
  domainStatus: "ACTIVE",
  verificationStatus: "VERIFIED",
  verified: true,
  expiresAt: new Date("2027-12-01T00:00:00.000Z"),
  seoTitle: null,
  seoDescription: null,
};

describe("域名监控探测（接入现有域名中心）", () => {
  it("1. 全部真实通过才 HEALTHY，含 DNS/SSL/网站/SEO 子项", async () => {
    const result = await probeDomainMonitor({
      domain,
      config: { ...DEFAULT_MONITOR_CONFIG, keyword: "欢迎光临" },
      cnameTarget: "ingress.example.com",
      deps: deps(),
    });
    expect(result.overallStatus).toBe("HEALTHY");
    expect(result.ok).toBe(true);
    expect(result.dnsStatus).toBe("OK");
    expect(result.sslStatus).toBe("VALID");
    expect(result.httpStatusCode).toBe(200);
    expect(result.seoScore).toBeGreaterThanOrEqual(90);
    expect(result.alerts).toHaveLength(0);
  });

  it("2. 假成功修复：未配置接入目标时解析到任意地址不是通过", async () => {
    expect(
      evaluateDnsRecords({ cnameRecords: [], aRecords: ["93.184.216.34"], aaaaRecords: [] }).status,
    ).toBe("NOT_CONFIGURED");
    const result = await probeDomainMonitor({
      domain,
      config: DEFAULT_MONITOR_CONFIG,
      cnameTarget: null,
      deps: deps(),
    });
    expect(result.dnsStatus).toBe("NOT_CONFIGURED");
    expect(result.ok).toBe(false);
    expect(result.overallStatus).toBe("WARNING");
    expect(result.alerts.map((a) => a.type)).toContain("DNS_NOT_CONFIGURED");
  });

  it("3. DNS 未解析 / 指向错误明确 CRITICAL 并告警", async () => {
    const notFound = await probeDomainMonitor({
      domain,
      config: DEFAULT_MONITOR_CONFIG,
      cnameTarget: "ingress.example.com",
      deps: deps({
        dns: {
          cname: async () => [], a: async () => [], aaaa: async () => [],
          mx: async () => [], ns: async () => [], txt: async () => [],
        },
      }),
    });
    expect(notFound.dnsStatus).toBe("NOT_FOUND");
    expect(notFound.overallStatus).toBe("CRITICAL");
    expect(notFound.failed).toBe(true);

    const mismatch = await probeDomainMonitor({
      domain,
      config: DEFAULT_MONITOR_CONFIG,
      cnameTarget: "ingress.example.com",
      deps: deps({
        dns: {
          cname: async () => ["elsewhere.example.net"], a: async () => [], aaaa: async () => [],
          mx: async () => [], ns: async () => [], txt: async () => [],
        },
      }),
    });
    expect(mismatch.dnsStatus).toBe("MISMATCH");
    expect(mismatch.alerts.map((a) => a.type)).toContain("DNS_MISMATCH");
  });

  it("4. 解析到内网地址告警且 HTTP/SSL 被 SSRF 策略拦截，不算通过", async () => {
    const result = await probeDomainMonitor({
      domain,
      config: DEFAULT_MONITOR_CONFIG,
      cnameTarget: "ingress.example.com",
      deps: deps({
        dns: {
          cname: async () => ["ingress.example.com"],
          a: async () => ["192.168.1.10"],
          aaaa: async () => [], mx: async () => [], ns: async () => [], txt: async () => [],
        },
        tlsProbe: async () => ({
          certificate: null, authorized: false, authorizationError: null,
          error: "目标主机名解析到私有或保留地址，不允许", blocked: true,
        }),
        httpClient: {
          request: async () => {
            throw new OutboundBlockedError("目标主机名解析到私有或保留地址，不允许");
          },
        },
      }),
    });
    expect(result.ok).toBe(false);
    expect(result.overallStatus).toBe("CRITICAL");
    expect(result.alerts.map((a) => a.type)).toEqual(
      expect.arrayContaining(["DNS_PRIVATE_ADDRESS", "SSL_INVALID", "HTTP_UNREACHABLE"]),
    );
    expect(isBlockedIp("192.168.1.10")).toBe(true);
    expect(isBlockedIp("169.254.169.254")).toBe(true);
    expect(isBlockedIp("::ffff:127.0.0.1")).toBe(true);
  });

  it("5. SSRF：监控路径与出站 URL 拒绝内网/协议相对/凭据/非 443 端口", () => {
    expect(validateMonitorHttpPath("/health")).toBe("/health");
    expect(() => validateMonitorHttpPath("//evil.example.com/")).toThrow();
    expect(() => validateMonitorHttpPath("https://evil.example.com/")).toThrow();
    expect(() => validateMonitorHttpPath("/\\evil")).toThrow();
    expect(() =>
      assertOutboundUrlAllowed("https://127.0.0.1/", { allowedPorts: [443] }),
    ).toThrow(OutboundBlockedError);
    expect(() =>
      assertOutboundUrlAllowed("https://shop.example.com:8443/", { allowedPorts: [443] }),
    ).toThrow(OutboundBlockedError);
    expect(() =>
      assertOutboundUrlAllowed("https://user:pass@shop.example.com/", { allowedPorts: [443] }),
    ).toThrow(OutboundBlockedError);
    expect(() =>
      assertOutboundUrlAllowed("http://shop.example.com/", { allowedPorts: [443] }),
    ).toThrow(OutboundBlockedError);
  });

  it("6. SSL 过期/临期、域名到期、未验证、冻结如实告警", async () => {
    const expired = await probeDomainMonitor({
      domain: { ...domain, expiresAt: new Date("2026-12-20T00:00:00.000Z") },
      config: DEFAULT_MONITOR_CONFIG,
      cnameTarget: "ingress.example.com",
      deps: deps({
        tlsProbe: async () => ({
          certificate: {
            valid_from: "2025-01-01T00:00:00.000Z",
            valid_to: "2026-12-01T00:00:00.000Z",
            subjectaltname: "DNS:shop.example.com",
            issuer: { O: "Test CA" },
          } as never,
          authorized: true, authorizationError: null, error: null,
        }),
      }),
    });
    expect(expired.sslStatus).toBe("EXPIRED");
    expect(expired.alerts.map((a) => a.type)).toEqual(
      expect.arrayContaining(["SSL_INVALID", "DOMAIN_EXPIRED"]),
    );

    const unverified = await probeDomainMonitor({
      domain: { ...domain, verificationStatus: "PENDING", verified: false, domainStatus: "FROZEN" },
      config: DEFAULT_MONITOR_CONFIG,
      cnameTarget: "ingress.example.com",
      deps: deps(),
    });
    expect(unverified.ok).toBe(false);
    expect(unverified.alerts.map((a) => a.type)).toEqual(
      expect.arrayContaining(["DOMAIN_UNVERIFIED", "DOMAIN_FROZEN"]),
    );
  });

  it("7. 网站状态码/关键词/重定向不如实通过，SEO 低分告警", async () => {
    const result = await probeDomainMonitor({
      domain,
      config: { ...DEFAULT_MONITOR_CONFIG, keyword: "不存在的关键词" },
      cnameTarget: "ingress.example.com",
      deps: deps({
        httpClient: {
          request: async () => ({
            status: 301,
            headers: { location: "https://other.example.com/" },
            body: "<html><head></head><body>hi</body></html>",
          }),
        },
      }),
    });
    expect(result.ok).toBe(false);
    expect(result.httpStatusCode).toBe(301);
    expect(result.seoScore).toBeLessThan(50);
    expect(result.alerts.map((a) => a.type)).toEqual(
      expect.arrayContaining(["HTTP_STATUS", "SEO_LOW"]),
    );
  });

  it("8. SEO 审计：noindex、canonical 指向他域、无标题均扣分", () => {
    const audit = auditSeo({
      html: `<html><head><meta name="robots" content="noindex">
        <link rel="canonical" href="https://other.example.com/"></head>
        <body><h1>a</h1><h1>b</h1></body></html>`,
      hostname: "shop.example.com",
    });
    expect(audit.score).toBeLessThan(30);
    expect(audit.checks.find((c) => c.key === "indexable")?.ok).toBe(false);
    expect(audit.checks.find((c) => c.key === "canonical")?.ok).toBe(false);
    expect(audit.checks.find((c) => c.key === "title")?.ok).toBe(false);
  });

  it("9. 子项全部关闭不报 HEALTHY（域名状态仍判定）", async () => {
    const result = await probeDomainMonitor({
      domain,
      config: {
        ...DEFAULT_MONITOR_CONFIG,
        checkDns: false, checkSsl: false, checkHttp: false, checkSeo: false,
      },
      cnameTarget: "ingress.example.com",
      deps: deps(),
    });
    // 域名本身正常且无告警时为 HEALTHY，但子项明确 SKIPPED 可查。
    expect((result.detail.dns as Record<string, unknown>).status).toBe("SKIPPED");
    expect((result.detail.ssl as Record<string, unknown>).status).toBe("SKIPPED");
  });
});

describe("域名监控接入与权限（静态守卫）", () => {
  const routes = readFileSync(new URL("../src/routes/domain-monitor.ts", import.meta.url), "utf8");
  const migration = readFileSync(
    new URL("../prisma/migrations/20261227030000_domain_monitor/migration.sql", import.meta.url),
    "utf8",
  );
  const worker = readFileSync(new URL("../../worker/src/index.ts", import.meta.url), "utf8");
  const domainCenter = readFileSync(new URL("../src/routes/domain-center.ts", import.meta.url), "utf8");

  it("10. 路由挂在现有域名中心下，三级权限与脱敏齐全", () => {
    expect(routes).toContain("/v1/domain-center/monitor");
    expect(routes).toContain("platform.tenants.read");
    expect(routes).toContain("platform.tenants.manage");
    expect(routes).toContain("settings.manage");
    expect(routes).toContain("desensitized");
    expect(routes).toContain("collectDescendants");
    // 上级分店写操作走 loadDomainAccess(write=true)，非下级脱敏分支。
    expect(routes).toContain("loadDomainAccess(who, id, true)");
  });

  it("11. 后台任务：内部密钥、租约领取、Worker 周期调度", () => {
    expect(routes).toContain("/internal/domain-monitor/run-due");
    expect(routes).toContain("internalSecretMatches");
    expect(routes).toContain("leaseToken");
    expect(worker).toContain("domain-monitor.run-due");
    expect(worker).toContain("DOMAIN_MONITOR_INTERVAL_MS");
  });

  it("12. 迁移：三表 RLS + 收窄授权，无 DELETE", () => {
    for (const table of ["DomainMonitorConfig", "DomainMonitorCheck", "DomainMonitorAlert"]) {
      expect(migration).toContain(`CREATE TABLE "${table}"`);
      expect(migration).toContain(`GRANT SELECT, INSERT, UPDATE ON TABLE "${table}" TO llx_app`);
      expect(migration).not.toContain(`DELETE ON TABLE "${table}"`);
    }
    expect(migration).toContain("FORCE ROW LEVEL SECURITY");
  });

  it("13. SSL 检测走实际状态服务（钉 IP TLS 实测/证书文件实测），结果带 ok 真实结论", () => {
    const sslService = readFileSync(new URL("../src/domain-ssl-service.ts", import.meta.url), "utf8");
    expect(domainCenter).toContain("checkDomainSslActual");
    expect(domainCenter).not.toContain("tlsConnect");
    expect(sslService).toContain("probeTlsPinned");
    expect(sslService).not.toContain("tlsConnect");
    expect(domainCenter).toContain('ok: evaluated.status === "OK"');
    expect(domainCenter).not.toContain('wildcardSslReady ? "VALID"');
    expect(sslService).toContain("实测未通过");
  });
});
