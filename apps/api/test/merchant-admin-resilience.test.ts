import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * 商家后台打开与样式回归（静态检查，不连真实库、不触生产）：
 * - 商家样式独立成文件随路由加载，不依赖商城全局样式表；
 * - 页面异常有中文错误页，不落到框架默认英文异常页；
 * - 接口字段缺失、路径为空、浏览器存储不可用时不整页异常；
 * - 菜单为纯文字，文案为正式表述，无渐变与玻璃拟态。
 */

const storefrontApp = join(process.cwd(), "..", "storefront", "app");
const merchantDir = join(storefrontApp, "merchant-admin");

function read(path: string): string {
  return readFileSync(path, "utf8");
}

describe("商家后台样式与异常恢复", () => {
  it("商家样式独立加载，商城全局样式不再承载商家后台规则", () => {
    const layout = read(join(merchantDir, "layout.tsx"));
    expect(layout).toContain('import "./merchant.css"');
    const merchantCss = read(join(merchantDir, "merchant.css"));
    expect(merchantCss).toContain(".merchant-console");
    expect(merchantCss).toContain(".mc-sidebar");
    expect(merchantCss).toContain("min-width: 0");
    expect(merchantCss).not.toContain("linear-gradient");
    expect(merchantCss).not.toContain("backdrop-filter");
    const globals = read(join(storefrontApp, "globals.css"));
    expect(globals).not.toContain(".mc-sidebar");
    expect(globals).not.toContain(".mc-nav a");
  });

  it("商家后台与全站都有中文错误页", () => {
    const merchantError = read(join(merchantDir, "error.tsx"));
    expect(merchantError).toContain("商家后台暂时无法打开");
    expect(merchantError).toContain("重新加载");
    expect(merchantError).not.toContain("Application error");
    expect(existsSync(join(storefrontApp, "global-error.tsx"))).toBe(true);
    const globalError = read(join(storefrontApp, "global-error.tsx"));
    expect(globalError).toContain("页面暂时无法打开");
    // 全局样式失效时错误页仍有版式：样式必须内联。
    expect(globalError).toContain("style={{");
  });

  it("外壳对空路径与不可用存储做防护，菜单为纯文字", () => {
    const shell = read(join(merchantDir, "merchant-shell.tsx"));
    expect(shell).toContain('usePathname() ?? ""');
    expect(shell).toContain("window.sessionStorage.getItem");
    expect(shell).toMatch(/try \{[\s\S]*sessionStorage/);
    expect(shell).not.toContain("item.icon");
    expect(shell).toContain("normalizeMerchant");
    expect(shell).toContain("商家后台暂时无法打开");
  });

  it("概览与列表页对接口字段做归一化", () => {
    const ui = read(join(merchantDir, "ui.tsx"));
    expect(ui).toContain("export function asArray");
    expect(ui).toContain("export function asNumber");
    const overview = read(join(merchantDir, "page.tsx"));
    expect(overview).toContain("normalizeOverview");
    for (const page of ["products", "orders", "settlements", "withdrawals"]) {
      const source = read(join(merchantDir, page, "page.tsx"));
      expect(source, page).toContain("asArray(");
      expect(source, page).not.toContain("result.items ?? []");
    }
    const api = read(join(storefrontApp, "lib", "api.ts"));
    expect(api).toContain("币种代码异常时按人民币显示");
  });

  it("商家后台文案为正式表述", () => {
    const files = [
      "layout.tsx",
      "merchant-shell.tsx",
      "page.tsx",
      "ui.tsx",
      "image-uploader.tsx",
      join("products", "page.tsx"),
      join("orders", "page.tsx"),
      join("settlements", "page.tsx"),
      join("withdrawals", "page.tsx"),
      join("settings", "page.tsx"),
    ];
    const banned = ["赋能", "助力", "一键", "轻松搞定", "全新升级", "生态闭环", "打造", "探索之旅"];
    for (const file of files) {
      const source = read(join(merchantDir, file));
      for (const word of banned) {
        expect(source, `${file} 不应包含「${word}」`).not.toContain(word);
      }
    }
  });
});
