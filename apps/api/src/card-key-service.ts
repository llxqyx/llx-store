import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import type { ApiConfig } from "./config.js";
import { badRequest, notFound } from "./errors.js";
import { encryptSecret } from "./secret.js";

type Tx = Prisma.TransactionClient;

/**
 * 卡密库存与订单锁定。
 *
 * 状态流转：AVAILABLE --下单--> RESERVED（绑定订单明细）
 *           RESERVED --确认到账--> DELIVERED
 *           RESERVED --取消/超时--> AVAILABLE（释放回库存）
 * 商品可售库存与卡密数量联动：stock = reservedStock + 可用卡密数，
 * 导入/删除未使用卡密后自动同步，避免不限量超卖。
 */

export async function syncCardKeyStock(
  tx: Tx,
  tenantId: string,
  productId: string,
  variantId?: string | null,
): Promise<void> {
  const available = await tx.cardKey.count({
    where: {
      tenantId,
      productId,
      variantId: variantId ?? null,
      status: "AVAILABLE",
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
    },
  });
  if (variantId) {
    const variant = await tx.productVariant.findFirst({
      where: { id: variantId, tenantId, productId },
      select: { reservedStock: true },
    });
    if (!variant) return;
    await tx.productVariant.update({
      where: { id: variantId },
      data: { stock: variant.reservedStock + available },
    });
  } else {
    const product = await tx.product.findFirst({
      where: { id: productId, tenantId },
      select: { reservedStock: true },
    });
    if (!product) return;
    await tx.product.update({
      where: { id: productId },
      data: { stock: product.reservedStock + available },
    });
  }
}

export async function importCardKeys(
  tx: Tx,
  config: ApiConfig,
  tenantId: string,
  input: {
    productId: string;
    variantId?: string;
    values: string[];
    expiresAt?: string;
    /** 商家自助导入时限定只能导入自己商品的卡密。 */
    merchantId?: string;
  },
): Promise<{ imported: number; skipped: number }> {
  const product = await tx.product.findFirst({
    where: {
      id: input.productId,
      tenantId,
      ...(input.merchantId ? { merchantId: input.merchantId } : {}),
    },
  });
  if (!product) throw notFound("商品不存在");
  if (product.kind !== "CARD_KEY") {
    throw badRequest("只有卡密商品可以导入卡密，请先把商品类型改为卡密");
  }
  if (input.variantId) {
    const variant = await tx.productVariant.findFirst({
      where: { id: input.variantId, tenantId, productId: product.id },
    });
    if (!variant) throw badRequest("规格不属于该商品");
  }
  let imported = 0;
  let skipped = 0;
  for (const value of [...new Set(input.values)]) {
    const valueHash = createHash("sha256").update(value).digest("hex");
    const existing = await tx.cardKey.findUnique({
      where: { tenantId_valueHash: { tenantId, valueHash } },
    });
    if (existing) {
      skipped += 1;
      continue;
    }
    await tx.cardKey.create({
      data: {
        tenantId,
        productId: product.id,
        variantId: input.variantId,
        encryptedValue: encryptSecret(value, config.dataEncryptionKeyring, "card-key"),
        valueHash,
        expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
      },
    });
    imported += 1;
  }
  await syncCardKeyStock(tx, tenantId, product.id, input.variantId ?? null);
  return { imported, skipped };
}

/**
 * 下单时锁定具体卡密。必须在订单创建的同一事务内调用；
 * 卡密不足直接抛错回滚整单，客户看到库存不足提示，不能下单。
 */
export async function reserveCardKeysForOrder(
  tx: Tx,
  tenantId: string,
  orderId: string,
): Promise<void> {
  const items = await tx.orderItem.findMany({
    where: { tenantId, orderId, productKind: "CARD_KEY" },
  });
  for (const item of items) {
    const already = await tx.cardKey.count({
      where: {
        tenantId,
        orderItemId: item.id,
        status: { in: ["RESERVED", "DELIVERED"] },
      },
    });
    const needed = item.quantity - already;
    if (needed <= 0) continue;
    const rows = item.variantId
      ? await tx.$queryRaw<Array<{ id: string }>>`
          SELECT "id" FROM "CardKey"
          WHERE "tenantId" = ${tenantId}
            AND "productId" = ${item.productId}
            AND "variantId" = ${item.variantId}
            AND "status" = 'AVAILABLE'
            AND ("expiresAt" IS NULL OR "expiresAt" > NOW())
          ORDER BY "createdAt" ASC
          LIMIT ${needed}
          FOR UPDATE SKIP LOCKED
        `
      : await tx.$queryRaw<Array<{ id: string }>>`
          SELECT "id" FROM "CardKey"
          WHERE "tenantId" = ${tenantId}
            AND "productId" = ${item.productId}
            AND "variantId" IS NULL
            AND "status" = 'AVAILABLE'
            AND ("expiresAt" IS NULL OR "expiresAt" > NOW())
          ORDER BY "createdAt" ASC
          LIMIT ${needed}
          FOR UPDATE SKIP LOCKED
        `;
    if (rows.length < needed) {
      throw badRequest(
        `卡密库存不足：${item.productName} 需要 ${item.quantity} 个，当前可用 ${already + rows.length} 个，请减少数量或稍后再试`,
      );
    }
    await tx.cardKey.updateMany({
      where: { id: { in: rows.map((row) => row.id) }, status: "AVAILABLE" },
      data: { status: "RESERVED", orderItemId: item.id, reservedAt: new Date() },
    });
  }
}

/** 取消/超时释放锁定卡密回可用库存；已发出的不动。 */
export async function releaseCardKeysForOrder(
  tx: Tx,
  tenantId: string,
  orderId: string,
): Promise<number> {
  const items = await tx.orderItem.findMany({
    where: { tenantId, orderId, productKind: "CARD_KEY" },
    select: { id: true },
  });
  if (items.length === 0) return 0;
  const result = await tx.cardKey.updateMany({
    where: {
      tenantId,
      orderItemId: { in: items.map((item) => item.id) },
      status: "RESERVED",
    },
    data: { status: "AVAILABLE", orderItemId: null, reservedAt: null },
  });
  return result.count;
}

const CHARSETS: Record<string, string> = {
  UPPER_DIGITS: "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
  LETTERS_DIGITS: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789",
  DIGITS: "0123456789",
  HEX: "0123456789ABCDEF",
};
const AMBIGUOUS = new Set(["0", "O", "1", "I", "l"]);

export interface GenerateCardKeysInput {
  productId: string;
  variantId?: string;
  quantity: number;
  prefix?: string;
  length: number;
  charset: "UPPER_DIGITS" | "LETTERS_DIGITS" | "DIGITS" | "HEX";
  groupSize: number;
  separator: "-" | "_" | "";
  avoidAmbiguous: boolean;
  expiresAt?: string;
  merchantId?: string;
  /** 仅生成当次返回明文供导出一次；默认不回显。调用方必须写审计。 */
  exportOnce?: boolean;
}

/**
 * 自动生成卡密并直接加密入库，不经手工粘贴，避免配置错误。
 * 随机源为密码学安全随机；生成前查哈希防与库存重复，批内去重。
 */
export async function generateCardKeys(
  tx: Tx,
  config: ApiConfig,
  tenantId: string,
  input: GenerateCardKeysInput,
): Promise<{ generated: number; values?: string[] }> {
  const { randomInt } = await import("node:crypto");
  let alphabet = CHARSETS[input.charset] ?? CHARSETS.UPPER_DIGITS!;
  if (input.avoidAmbiguous) {
    alphabet = [...alphabet].filter((char) => !AMBIGUOUS.has(char)).join("");
  }
  const makeOne = (): string => {
    let raw = "";
    for (let i = 0; i < input.length; i += 1) {
      raw += alphabet[randomInt(alphabet.length)];
    }
    const grouped = input.groupSize > 0 && input.separator
      ? raw.match(new RegExp(`.{1,${input.groupSize}}`, "g"))!.join(input.separator)
      : raw;
    return input.prefix ? `${input.prefix}${input.separator || "-"}${grouped}` : grouped;
  };

  const values: string[] = [];
  const seen = new Set<string>();
  let attempts = 0;
  while (values.length < input.quantity) {
    attempts += 1;
    if (attempts > input.quantity * 50 + 100) {
      throw badRequest("卡密生成空间不足，请增加长度或更换格式后重试");
    }
    const value = makeOne();
    const valueHash = createHash("sha256").update(value).digest("hex");
    if (seen.has(valueHash)) continue;
    seen.add(valueHash);
    const existing = await tx.cardKey.findUnique({
      where: { tenantId_valueHash: { tenantId, valueHash } },
      select: { id: true },
    });
    if (existing) continue;
    values.push(value);
  }

  const result = await importCardKeys(tx, config, tenantId, {
    productId: input.productId,
    variantId: input.variantId,
    values,
    expiresAt: input.expiresAt,
    merchantId: input.merchantId,
  });
  if (result.imported !== input.quantity) {
    throw badRequest("卡密生成入库数量不一致，请重试");
  }
  return input.exportOnce
    ? { generated: result.imported, values }
    : { generated: result.imported };
}
