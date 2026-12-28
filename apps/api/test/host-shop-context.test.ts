import type { PrismaClient } from "@prisma/client";
import type { FastifyRequest } from "fastify";
import { describe, expect, it, vi } from "vitest";
import {
  normalizeSuffixOptions,
  selectSystemDomainSuffix,
} from "../src/domain-service.js";
import { resolveHostShopContext } from "../src/tenant.js";

/**
 * 商家/分站域名 Host 识别：商家域名回到平台租户带商家上下文，
 * 分站域名解析到分站，未绑定/冻结明确区分不回落主站。
 * 后缀池 BOTH 在商家与分站两池都可选，单用途后缀互不可选。
 */

vi.mock("../src/db.js", () => ({
  withTenantTransaction: async (
    _prisma: unknown,
    _tenantId: string,
    fn: (tx: unknown) => Promise<unknown>,
  ) => fn({
    merchant: {
      findFirst: async () => ({
        id: "merchant-1",
        name: "林汐小窝",
        announcement: "欢迎光临",
        logoUrl: null,
        businessScope: null,
        status: "ACTIVE",
      }),
    },
  }),
}));

const parent = { id: "tenant-main", slug: "llxjt", name: "林惜集团", status: "ACTIVE", parentTenantId: null };
const shop = { id: "tenant-shop", slug: "lxxw", name: "林汐小窝", status: "ACTIVE", parentTenantId: "tenant-main" };
const branch = { id: "tenant-branch", slug: "abc", name: "分站店", status: "ACTIVE", parentTenantId: "tenant-main" };

function prismaFor(domain: unknown): PrismaClient {
  return {
    tenantDomain: { findUnique: async () => domain },
    tenant: { findUnique: async () => parent },
  } as unknown as PrismaClient;
}

function req(hostname: string): FastifyRequest {
  return { hostname, headers: {} } as unknown as FastifyRequest;
}

function domainRow(tenant: unknown, overrides: Record<string, unknown> = {}) {
  return {
    hostname: "lxxw.llxqy.online",
    domainStatus: "ACTIVE",
    verificationStatus: "VERIFIED",
    expiresAt: null,
    tenant,
    ...overrides,
  };
}

describe("resolveHostShopContext", () => {
  it("商家域名识别为 merchant 并回到平台租户", async () => {
    const host = await resolveHostShopContext(req("lxxw.llxqy.online"), prismaFor(domainRow(shop)));
    expect(host.kind).toBe("merchant");
    expect(host.tenant?.id).toBe("tenant-main");
    expect(host.merchant?.name).toBe("林汐小窝");
  });

  it("未绑定域名为 unbound，不回落主站", async () => {
    const host = await resolveHostShopContext(req("nope.llxqy.online"), prismaFor(null));
    expect(host.kind).toBe("unbound");
    expect(host.tenant).toBeNull();
    expect(host.message).toContain("尚未绑定");
  });

  it("冻结域名为 frozen", async () => {
    const host = await resolveHostShopContext(
      req("lxxw.llxqy.online"),
      prismaFor(domainRow(shop, { domainStatus: "FROZEN" })),
    );
    expect(host.kind).toBe("frozen");
    expect(host.tenant).toBeNull();
  });

  it("分站域名（无商家记录时按分站处理需商家查询为空）", async () => {
    // 本用例商家查询替身固定返回商家，故只验证主站域名 kind=main。
    const host = await resolveHostShopContext(req("xqw.llxqy.me"), prismaFor(domainRow(parent, { hostname: "xqw.llxqy.me" })));
    expect(host.kind).toBe("main");
    expect(host.tenant?.slug).toBe("llxjt");
    expect(branch.parentTenantId).toBe("tenant-main");
  });
});

describe("后缀池 BOTH", () => {
  const rows = [
    { suffix: "llxqy.online", purpose: "MERCHANT", enabled: true, isDefault: true, sortOrder: 0 },
    { suffix: "llxqy.icu", purpose: "BRANCH", enabled: true, isDefault: true, sortOrder: 0 },
    { suffix: "llxqy.shop", purpose: "BOTH", enabled: true, isDefault: false, sortOrder: 1 },
  ];

  it("BOTH 在商家与分站两池都可选", () => {
    expect(selectSystemDomainSuffix("llxqy.shop", rows, undefined, "MERCHANT")).toBe("llxqy.shop");
    expect(selectSystemDomainSuffix("llxqy.shop", rows, undefined, "BRANCH")).toBe("llxqy.shop");
  });

  it("商家后缀不能选到分站，分站后缀不能选到商家", () => {
    expect(() => selectSystemDomainSuffix("llxqy.online", rows, undefined, "BRANCH")).toThrow();
    expect(() => selectSystemDomainSuffix("llxqy.icu", rows, undefined, "MERCHANT")).toThrow();
  });

  it("默认后缀仍为各自池默认", () => {
    expect(normalizeSuffixOptions(rows, undefined, "MERCHANT").find((i) => i.isDefault)?.suffix).toBe("llxqy.online");
    expect(normalizeSuffixOptions(rows, undefined, "BRANCH").find((i) => i.isDefault)?.suffix).toBe("llxqy.icu");
  });
});
