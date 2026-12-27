import { describe, expect, it } from "vitest";
import { aggregateOrderItems, prepareOrderLines, type OrderProduct } from "../src/orders.js";

const cardProduct: OrderProduct = {
  id: "product-card",
  sku: "CARD-001",
  name: "激活码",
  kind: "CARD_KEY",
  fulfillmentMode: "AUTO",
  priceMinor: 1990,
  currency: "CNY",
  stock: 5,
  reservedStock: 1,
};

describe("订单基础校验", () => {
  it("合并同一商品的重复行", () => {
    expect(
      aggregateOrderItems([
        { productId: "a", quantity: 2 },
        { productId: "a", quantity: 3 },
      ]),
    ).toEqual([{ productId: "a", quantity: 5 }]);
  });

  it("重复行合并后不能绕过可用库存", () => {
    expect(() =>
      prepareOrderLines(
        [
          { productId: cardProduct.id, quantity: 3 },
          { productId: cardProduct.id, quantity: 3 },
        ],
        [cardProduct],
      ),
    ).toThrow("库存不足");
  });

  it("拒绝混合币种", () => {
    expect(() =>
      prepareOrderLines(
        [
          { productId: cardProduct.id, quantity: 1 },
          { productId: "product-usd", quantity: 1 },
        ],
        [
          cardProduct,
          { ...cardProduct, id: "product-usd", sku: "USD-001", currency: "USD" },
        ],
      ),
    ).toThrow("不同币种");
  });

  it("按整数最小货币单位计算总额", () => {
    const prepared = prepareOrderLines(
      [{ productId: cardProduct.id, quantity: 2 }],
      [cardProduct],
    );
    expect(prepared.totalMinor).toBe(3980);
    expect(prepared.lines[0].requiresReservation).toBe(true);
  });
});
