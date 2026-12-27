import { describe, expect, it, vi } from "vitest";
import { withTenantTransaction } from "../src/db.js";
import { checkoutSchema, UNLIMITED_STOCK } from "../src/routes/cart.js";

describe("通用商城结算参数", () => {
  it("可选字段传空字符串按未填写处理，不整单失败", () => {
    const parsed = checkoutSchema.parse({
      email: " Buyer@Example.com ",
      referralCode: "",
      currency: "",
      address: {
        recipientName: "张三",
        phone: "13800000000",
        province: "广东省",
        city: "深圳市",
        district: "",
        addressLine: "南山区科技园 1 号",
        postalCode: "",
      },
      invoice: { type: "PERSONAL", title: "张三", taxId: "" },
    });
    expect(parsed.email).toBe("buyer@example.com");
    expect(parsed.referralCode).toBeUndefined();
    expect(parsed.currency).toBeUndefined();
    expect(parsed.address?.district).toBeUndefined();
    expect(parsed.address?.postalCode).toBeUndefined();
    expect(parsed.invoice?.taxId).toBeUndefined();
  });

  it("结算币种统一大写，非法邮箱仍被拒绝", () => {
    expect(checkoutSchema.parse({ currency: "usd" }).currency).toBe("USD");
    expect(() => checkoutSchema.parse({ email: "not-an-email" })).toThrow();
    expect(() => checkoutSchema.parse({ currency: "US" })).toThrow();
  });

  it("不限库存哨兵值与后台留空落库规则一致", () => {
    expect(UNLIMITED_STOCK).toBe(999_999_999);
  });
});

describe("结算事务超时", () => {
  it("显式传入的 maxWait/timeout 透传给 Prisma 事务", async () => {
    const executeRaw = vi.fn(async () => 1);
    const transaction = vi.fn(
      async (callback: (tx: unknown) => Promise<string>, options?: unknown) => {
        expect(options).toEqual({ maxWait: 10_000, timeout: 20_000 });
        return callback({ $executeRaw: executeRaw });
      },
    );
    const prisma = { $transaction: transaction } as never;
    const result = await withTenantTransaction(
      prisma,
      "tenant-1",
      async () => "ok",
      undefined,
      { maxWait: 10_000, timeout: 20_000 },
    );
    expect(result).toBe("ok");
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(executeRaw).toHaveBeenCalledTimes(1);
  });

  it("未传选项时保持 Prisma 默认事务行为", async () => {
    const transaction = vi.fn(
      async (callback: (tx: unknown) => Promise<string>, options?: unknown) => {
        expect(options).toBeUndefined();
        return callback({ $executeRaw: vi.fn(async () => 1) });
      },
    );
    const prisma = { $transaction: transaction } as never;
    await expect(
      withTenantTransaction(prisma, "tenant-1", async () => "ok"),
    ).resolves.toBe("ok");
  });
});
