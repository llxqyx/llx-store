import { describe, expect, it } from "vitest";
import { generateCardKeys } from "../src/card-key-service.js";
import { testSecretFields } from "./helpers/test-config.js";

const testConfig = testSecretFields() as never;

function fakeTx() {
  const created: Array<Record<string, unknown>> = [];
  const product = {
    id: "prod-1",
    tenantId: "tenant-1",
    kind: "CARD_KEY",
    merchantId: "merchant-1",
    reservedStock: 0,
  };
  const tx = {
    product: {
      findFirst: async () => product,
      update: async () => product,
    },
    productVariant: { findFirst: async () => null },
    cardKey: {
      findUnique: async () => null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        created.push(data);
        return data;
      },
      count: async () => created.length,
    },
  };
  return { tx: tx as never, created };
}

describe("卡密自动生成", () => {
  it("按前缀/长度/分组生成并加密入库，默认不回显明文", async () => {
    const { tx, created } = fakeTx();
    const result = await generateCardKeys(tx, testConfig, "tenant-1", {
      productId: "prod-1",
      quantity: 20,
      prefix: "LLX",
      length: 16,
      charset: "UPPER_DIGITS",
      groupSize: 4,
      separator: "-",
      avoidAmbiguous: true,
      merchantId: "merchant-1",
    });
    expect(result.generated).toBe(20);
    expect(result.values).toBeUndefined();
    expect(created).toHaveLength(20);
    for (const row of created) {
      expect(String(row.encryptedValue)).not.toMatch(/^LLX-/);
      expect(String(row.valueHash)).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(new Set(created.map((row) => row.valueHash)).size).toBe(20);
  });

  it("导出一次时返回明文且格式正确、无易混淆字符", async () => {
    const { tx } = fakeTx();
    const result = await generateCardKeys(tx, testConfig, "tenant-1", {
      productId: "prod-1",
      quantity: 10,
      prefix: "LLX",
      length: 16,
      charset: "UPPER_DIGITS",
      groupSize: 4,
      separator: "-",
      avoidAmbiguous: true,
      exportOnce: true,
    });
    expect(result.values).toHaveLength(10);
    for (const value of result.values!) {
      expect(value).toMatch(/^LLX-[A-HJ-NP-Z2-9]{4}(-[A-HJ-NP-Z2-9]{4}){3}$/);
    }
    expect(new Set(result.values).size).toBe(10);
  });
});
