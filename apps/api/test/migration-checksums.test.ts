import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// 校验脚本是 scripts 下的纯 JS，测试与发布门禁共用同一实现。
// @ts-ignore - .mjs 无类型声明，运行时由 vitest 直接加载
import { verifyMigrationChecksums } from "../../../scripts/verify-migration-checksums.mjs";

// 迁移 SHA-256 清单守卫：Prisma 不检出已应用迁移篡改（隔离实测），
// 外部清单必须能检出改写、缺失与未登记新增。篡改只在临时副本做。

const repoRoot = join(process.cwd(), "..", "..");
const tempDirs: string[] = [];

function copyMigrationsToTemp(): string {
  const root = mkdtempSync(join(tmpdir(), "llx-migration-checksum-"));
  tempDirs.push(root);
  mkdirSync(join(root, "apps", "api", "prisma"), { recursive: true });
  mkdirSync(join(root, "scripts"), { recursive: true });
  cpSync(
    join(repoRoot, "apps", "api", "prisma", "migrations"),
    join(root, "apps", "api", "prisma", "migrations"),
    { recursive: true },
  );
  cpSync(
    join(repoRoot, "scripts", "migration-sha256-manifest.txt"),
    join(root, "scripts", "migration-sha256-manifest.txt"),
  );
  return root;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("迁移 SHA-256 清单校验", () => {
  it("仓库当前迁移与清单一致", () => {
    expect(verifyMigrationChecksums(repoRoot)).toEqual([]);
  });

  it("篡改负测：已登记迁移追加注释即被检出", () => {
    const root = copyMigrationsToTemp();
    const manifest = readFileSync(
      join(root, "scripts", "migration-sha256-manifest.txt"),
      "utf8",
    );
    const firstRel = manifest
      .split("\n")
      .find((line) => /^[0-9a-f]{64} {2}/.test(line))!
      .split("  ")[1];
    appendFileSync(join(root, firstRel), "\n-- tampered\n");
    const errors = verifyMigrationChecksums(root) as string[];
    expect(errors.join("\n")).toContain("SHA-256 不一致");
    expect(errors.join("\n")).toContain(firstRel);
  });

  it("篡改负测：删除已登记迁移、新增未登记迁移均被检出", () => {
    const root = copyMigrationsToTemp();
    const manifest = readFileSync(
      join(root, "scripts", "migration-sha256-manifest.txt"),
      "utf8",
    );
    const firstRel = manifest
      .split("\n")
      .find((line) => /^[0-9a-f]{64} {2}/.test(line))!
      .split("  ")[1];
    rmSync(join(root, firstRel));
    mkdirSync(join(root, "apps", "api", "prisma", "migrations", "29990101000000_unregistered"), {
      recursive: true,
    });
    writeFileSync(
      join(
        root,
        "apps",
        "api",
        "prisma",
        "migrations",
        "29990101000000_unregistered",
        "migration.sql",
      ),
      "SELECT 1;\n",
    );
    const errors = (verifyMigrationChecksums(root) as string[]).join("\n");
    expect(errors).toContain("文件缺失");
    expect(errors).toContain("未登记清单");
  });

  it("命令行入口对篡改副本 exit 1（发布门禁形态）", () => {
    const root = copyMigrationsToTemp();
    const manifest = readFileSync(
      join(root, "scripts", "migration-sha256-manifest.txt"),
      "utf8",
    );
    const firstRel = manifest
      .split("\n")
      .find((line) => /^[0-9a-f]{64} {2}/.test(line))!
      .split("  ")[1];
    appendFileSync(join(root, firstRel), "\n-- tampered\n");
    let exitCode = 0;
    let output = "";
    try {
      execFileSync(
        "node",
        [join(repoRoot, "scripts", "verify-migration-checksums.mjs"), "--root", root],
        { encoding: "utf8" },
      );
    } catch (error) {
      const err = error as { status?: number; stdout?: string; stderr?: string };
      exitCode = err.status ?? 0;
      output = `${err.stdout ?? ""}${err.stderr ?? ""}`;
    }
    expect(exitCode).toBe(1);
    expect(output).toContain("迁移 SHA-256 校验失败");
  });
});
