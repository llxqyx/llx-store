import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// RLS 静态守卫：与 scripts/check-rls-access.mjs 同一口径，防止改完又漏。
// 真实隔离行为（无上下文/跨租户/列授权/平台角色）由隔离 PostgreSQL
// 回归验证，见 docs/RLS隔离回归报告.md；本测试只守代码与迁移文本。
const root = join(process.cwd(), "..", "..");

describe("RLS 静态扫描", () => {
  it("A/B/B-U 类无裸 prisma 访问、平台 client 使用点已登记、tenantId 模型全分类", () => {
    const output = execFileSync("node", ["scripts/check-rls-access.mjs"], {
      cwd: root,
      encoding: "utf8",
    });
    expect(output).toContain("RLS 静态扫描通过");
    expect(output).toContain("A 类 34");
    expect(output).toContain("B 类 5");
    expect(output).toContain("B-U 类 2");
  });

  it("StoreApplication B-U 迁移含本人/平台策略且删除邀请码明文列", () => {
    const migration = readFileSync(
      join(
        root,
        "apps/api/prisma/migrations/20261226050000_store_application_rls/migration.sql",
      ),
      "utf8",
    );
    for (const policy of [
      "StoreApplication_owner_select",
      "StoreApplication_owner_insert",
      "StoreApplication_owner_update",
      "StoreApplication_platform",
    ]) {
      expect(migration).toContain(`"${policy}"`);
    }
    expect(migration).toContain('ALTER TABLE "StoreApplication" FORCE ROW LEVEL SECURITY');
    expect(migration).toContain('DROP COLUMN IF EXISTS "inviteCode"');
    // 本人 INSERT/UPDATE 状态收窄：伪造 APPROVED/回填建店字段被 WITH CHECK 拒。
    expect(migration).toContain(`"status" = 'PENDING_PAYMENT'`);
    expect(migration).toContain(`"status" IN ('PENDING_PAYMENT', 'CANCELLED')`);
    const schema = readFileSync(join(root, "apps/api/prisma/schema.prisma"), "utf8");
    const block = schema.match(/^model StoreApplication \{([\s\S]*?)^\}/m)?.[1] ?? "";
    expect(block).not.toMatch(/^\s+inviteCode\s/m);
    expect(block).toMatch(/^\s+parentTenantId\s/m);
    const commercial = readFileSync(
      join(root, "apps/api/src/routes/commercial-center.ts"),
      "utf8",
    );
    expect(commercial).not.toMatch(/\bprisma\.storeApplication\b/);
    expect(commercial).not.toMatch(/inviteCode:\s*body\.inviteCode\?\./);
  });

  it("UserAvatarAsset 迁移含用户所有权 RLS、令牌读与通知分类", () => {
    const migration = readFileSync(
      join(
        root,
        "apps/api/prisma/migrations/20261226090000_profile_avatar_notifications/migration.sql",
      ),
      "utf8",
    );
    for (const policy of [
      "UserAvatarAsset_token_read",
      "UserAvatarAsset_owner_insert",
      "UserAvatarAsset_owner_update",
    ]) {
      expect(migration).toContain(`"${policy}"`);
    }
    expect(migration).toContain('ALTER TABLE "UserAvatarAsset" FORCE ROW LEVEL SECURITY');
    expect(migration).toContain('ADD COLUMN "category"');
    expect(migration).toContain("'SECURITY'");
    const schema = readFileSync(join(root, "apps/api/prisma/schema.prisma"), "utf8");
    expect(schema).toContain("model UserAvatarAsset");
  });

  it("jobs 租户路径不暴露 tenantId 为 NULL 的平台行", () => {
    const jobs = readFileSync(join(root, "apps/api/src/routes/jobs.ts"), "utf8");
    const codeLines = jobs
      .split("\n")
      .filter((line) => !line.trim().startsWith("//"))
      .join("\n");
    expect(codeLines).not.toMatch(/tenantId:\s*null/);
  });

  it("迁移含 FORCE、USING/WITH CHECK 与 C 类 REVOKE DELETE", () => {
    const migration = readFileSync(
      join(
        root,
        "apps/api/prisma/migrations/20261226040000_tenant_rls_completion/migration.sql",
      ),
      "utf8",
    );
    expect(migration).toContain("FORCE ROW LEVEL SECURITY");
    expect(migration).toContain("WITH CHECK");
    expect(migration).toContain('REVOKE DELETE ON TABLE "TenantDomain" FROM llx_app');
    expect(migration).toContain("TO llx_platform");
  });
});
