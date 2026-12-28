import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MARQUEE_PLACEMENT } from "../src/routes/site-notices.js";

/**
 * 站点提示隔离口径：
 * - 跑马灯复用 Advertisement，商家自有带 merchantId，店铺自有为空；
 * - 前台按 Host 归属取数，总部跑马灯不进商家/分站；
 * - 页脚提示商家用自有字段，不再借商家公告/主站品牌；
 * - 注册违规弹窗文案总部配置，默认启用且含封号处理。
 */
const root = join(process.cwd(), "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

describe("site notices isolation", () => {
  it("marquee placement is dedicated", () => {
    expect(MARQUEE_PLACEMENT).toBe("跑马灯");
  });

  it("public marquee filters by merchant ownership", () => {
    const source = read("apps/api/src/routes/site-notices.ts");
    expect(source).toContain("merchantId: host.merchant ? host.merchant.id : null");
    expect(source).toContain('placement: MARQUEE_PLACEMENT');
  });

  it("merchant footer uses merchant-owned fields, not announcement", () => {
    const source = read("apps/api/src/routes/multitenant.ts");
    expect(source).toContain("footerText: host.merchant.footerText ?? null");
    expect(source).not.toContain("footerText: host.merchant.announcement");
  });

  it("admin advertisement list excludes merchant-owned items", () => {
    const source = read("apps/api/src/routes/business-center.ts");
    expect(source).toContain("where: { tenantId: tenant.id, merchantId: null }");
  });

  it("registration notice defaults to enabled with ban warning", () => {
    const migration = read(
      "apps/api/prisma/migrations/20261228240000_site_notices/migration.sql",
    );
    expect(migration).toContain("封停账号");
    expect(migration).toContain('"enabled" BOOLEAN NOT NULL DEFAULT true');
  });
});
