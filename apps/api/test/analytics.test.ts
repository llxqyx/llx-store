import { describe, expect, it } from "vitest";
import { toCsv } from "../src/analytics-service.js";

describe("CSV 导出", () => {
  it("转义逗号和引号并带 BOM", () => {
    const csv = toCsv(["名称"], [['a,"b"']]);
    expect(csv.startsWith("\uFEFF")).toBe(true);
    expect(csv).toContain('"a,""b"""');
  });
});

import { toExcelXml } from "../src/analytics-service.js";

describe("Excel 导出", () => {
  it("生成可被 Excel 打开的 SpreadsheetML", () => {
    const xml = toExcelXml(["商品", "金额"], [["测试<商品>", 12.5]]);
    expect(xml).toContain("Excel.Sheet");
    expect(xml).toContain("测试&lt;商品&gt;");
    expect(xml).toContain('ss:Type="Number">12.5');
  });
});

import { rankBranches, zonedDateKey, zonedDayStart } from "../src/analytics-service.js";

describe("数据工作台时区口径", () => {
  it("Asia/Shanghai 日期键与当日零点", () => {
    // 2026-12-26T17:30Z = 上海 2026-12-27 01:30
    const now = new Date("2026-12-26T17:30:00.000Z");
    expect(zonedDateKey(now, "Asia/Shanghai")).toBe("2026-12-27");
    expect(zonedDayStart(now, "Asia/Shanghai").toISOString()).toBe("2026-12-26T16:00:00.000Z");
  });
  it("非法时区回退上海", () => {
    expect(zonedDateKey(new Date("2026-12-26T17:30:00.000Z"), "Not/AZone")).toBe("2026-12-27");
  });
});

describe("分站排行", () => {
  it("按销售额、已支付单数排序并截断", () => {
    const rows = rankBranches([
      { tenantId: "a", name: "甲站", slug: "a", status: "ACTIVE", isCurrent: true, orders: 3, paidOrders: 2, revenueMinor: 1000 },
      { tenantId: "b", name: "乙站", slug: "b", status: "ACTIVE", isCurrent: false, orders: 5, paidOrders: 5, revenueMinor: 1000 },
      { tenantId: "c", name: "丙站", slug: "c", status: "ACTIVE", isCurrent: false, orders: 1, paidOrders: 1, revenueMinor: 9000 },
    ], 2);
    expect(rows.map((row) => row.slug)).toEqual(["c", "b"]);
  });
  it("空数据返回空排行（空状态）", () => {
    expect(rankBranches([])).toEqual([]);
  });
});
