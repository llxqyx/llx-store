import { badRequest } from "./errors.js";

export interface RequestedOrderItem {
  productId: string;
  quantity: number;
}

export interface OrderProduct {
  id: string;
  merchantId?: string | null;
  sku: string;
  name: string;
  kind: "PHYSICAL" | "CARD_KEY" | "DIGITAL_FILE" | "MEMBERSHIP" | "SERVICE";
  fulfillmentMode: "AUTO" | "MANUAL" | "SUPPLIER_API";
  priceMinor: number;
  currency: string;
  stock: number;
  reservedStock: number;
}

export interface PreparedOrderLine {
  product: OrderProduct;
  quantity: number;
  unitPriceMinor: number;
  lineTotalMinor: number;
  requiresReservation: boolean;
}

const MAX_POSTGRES_INT = 2_147_483_647;

export function aggregateOrderItems(items: RequestedOrderItem[]): RequestedOrderItem[] {
  const quantities = new Map<string, number>();
  for (const item of items) {
    quantities.set(item.productId, (quantities.get(item.productId) ?? 0) + item.quantity);
  }
  return [...quantities.entries()].map(([productId, quantity]) => {
    if (quantity > 10_000) {
      throw badRequest("单个商品购买数量超过上限");
    }
    return { productId, quantity };
  });
}

export function prepareOrderLines(
  requestedItems: RequestedOrderItem[],
  products: OrderProduct[],
): { lines: PreparedOrderLine[]; currency: string; totalMinor: number } {
  const aggregated = aggregateOrderItems(requestedItems);
  const productById = new Map(products.map((product) => [product.id, product]));

  if (productById.size !== aggregated.length) {
    throw badRequest("订单包含不存在、未上架或不属于当前店铺的商品");
  }

  const currencies = new Set(products.map((product) => product.currency));
  if (currencies.size !== 1) {
    throw badRequest("同一订单不能混合不同币种的商品");
  }

  let total = 0n;
  const lines = aggregated.map((item) => {
    const product = productById.get(item.productId)!;
    const requiresReservation = product.kind !== "SERVICE" && product.kind !== "MEMBERSHIP" && product.stock < 999999999;
    const availableStock = product.stock - product.reservedStock;

    if (requiresReservation && availableStock < item.quantity) {
      throw badRequest(`商品库存不足：${product.sku}`);
    }

    const lineTotal = BigInt(product.priceMinor) * BigInt(item.quantity);
    total += lineTotal;
    if (lineTotal > BigInt(MAX_POSTGRES_INT) || total > BigInt(MAX_POSTGRES_INT)) {
      throw badRequest("订单金额超过系统允许范围");
    }

    return {
      product,
      quantity: item.quantity,
      unitPriceMinor: product.priceMinor,
      lineTotalMinor: Number(lineTotal),
      requiresReservation,
    };
  });

  return {
    lines,
    currency: products[0].currency,
    totalMinor: Number(total),
  };
}
