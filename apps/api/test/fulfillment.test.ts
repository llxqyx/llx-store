import { describe, expect, it } from "vitest";
import { GenericSupplierAdapter, MockSupplierAdapter } from "../src/supplier-adapters.js";

describe("履约与供应商基础", () => {
  it("Mock 供应商同步商品并幂等生成供应商订单结果", async () => {
    const adapter = new MockSupplierAdapter();
    const products = await adapter.syncProducts();
    expect(products[0]?.supplierSku).toBe("MOCK-SUPPLIER-CARD-30D");

    const first = await adapter.submitOrder({
      orderNo: "LLX202612240001",
      supplierSku: products[0]!.supplierSku,
      quantity: 1,
      idempotencyKey: "supplier-order-1",
    });
    const second = await adapter.submitOrder({
      orderNo: "LLX202612240001",
      supplierSku: products[0]!.supplierSku,
      quantity: 1,
      idempotencyKey: "supplier-order-1",
    });
    expect(first.status).toBe("SUCCEEDED");
    expect(first.supplierOrderId).toBe(second.supplierOrderId);
    expect(first.deliveryContent).toContain("MOCK-SUPPLIER-KEY-");
  });

  it("真实供应商未配置协议时明确拒绝，不虚构接口", async () => {
    const adapter = new GenericSupplierAdapter();
    await expect(adapter.syncProducts()).rejects.toMatchObject({
      code: "SUPPLIER_NOT_CONFIGURED",
      statusCode: 501,
    });
  });
});
