import { createHash } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  assertCsrf,
  requireTenantPermission,
  requireUser,
  writeTenantAudit,
} from "../auth.js";
import type { ApiConfig } from "../config.js";
import { withTenantTransaction } from "../db.js";
import { AppError, badRequest, notFound } from "../errors.js";
import {
  completeManualFulfillment,
  processPaidOrderFulfillment,
  updateShipment,
} from "../fulfillment-service.js";
import { encryptSecret, internalSecretMatches } from "../secret.js";
import { generateCardKeys, importCardKeys, syncCardKeyStock } from "../card-key-service.js";
import { processResellerOrder } from "../reseller-service.js";
import { GenericSupplierAdapter, MockSupplierAdapter } from "../supplier-adapters.js";
import { resolveTenant } from "../tenant.js";
import { createDownloadUrl } from "../storage-service.js";

const cardKeyImportSchema = z.object({
  productId: z.string().min(1).max(128),
  variantId: z.string().min(1).max(128).optional(),
  values: z.array(z.string().trim().min(4).max(500)).min(1).max(1000),
  expiresAt: z.string().datetime().optional(),
});

const supplierSchema = z.object({
  code: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9_-]{1,62}$/),
  name: z.string().trim().min(1).max(120),
  type: z.enum(["MOCK", "GENERIC_API"]),
  enabled: z.boolean().default(false),
  baseUrl: z.string().url().max(2000).optional(),
  secret: z.string().min(8).max(500).optional(),
  config: z.record(z.string(), z.unknown()).optional(),
});

export function registerFulfillmentRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  config: ApiConfig,
): void {
  app.get("/v1/downloads/:token", async (req, reply) => {
    const query = z.object({ tenant: z.string().optional() }).parse(req.query);
    if (query.tenant && config.allowDevTenantHeader && !req.headers["x-tenant-slug"]) {
      req.headers["x-tenant-slug"] = query.tenant;
    }
    const tenant = await resolveTenant(req, prisma, config);
    const params = z.object({ token: z.string().min(20).max(200) }).parse(req.params);
    const tokenHash = createHash("sha256").update(params.token).digest("hex");
    const delivery = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const value = await tx.delivery.findFirst({
        where: {
          tenantId: tenant.id,
          downloadTokenHash: tokenHash,
          status: "DELIVERED",
          type: "DIGITAL_FILE",
        },
        include: { digitalAsset: { include: { storageAsset: true } } },
      });
      if (!value?.digitalAsset) return null;
      if (value.downloadExpiresAt && value.downloadExpiresAt <= new Date()) return null;
      await tx.delivery.update({
        where: { id: value.id },
        data: { downloadCount: { increment: 1 } },
      });
      return value;
    });
    if (!delivery?.digitalAsset) {
      throw new AppError(404, "DOWNLOAD_NOT_FOUND", "下载链接无效或已过期");
    }
    if (delivery.digitalAsset.storageAsset) {
      return reply.redirect(await createDownloadUrl(config, delivery.digitalAsset.storageAsset));
    }
    return reply.redirect(delivery.digitalAsset.storageUrl);
  });

  app.post("/v1/admin/orders/:orderId/fulfill", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "orders.manage");
    const params = z.object({ orderId: z.string().min(1).max(128) }).parse(req.params);
    const result = await processPaidOrderFulfillment(prisma, config, tenant, params.orderId);
    await processResellerOrder(prisma, tenant, params.orderId);
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "order.fulfillment_processed", "Order", params.orderId, result);
    return result;
  });

  app.get("/v1/admin/fulfillment-tasks", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "orders.read");
    const tasks = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.fulfillmentTask.findMany({
        where: { tenantId: tenant.id },
        orderBy: { createdAt: "desc" },
        take: 100,
        include: {
          order: { select: { orderNo: true, email: true, status: true } },
          orderItem: { select: { productName: true, variantName: true, quantity: true, productKind: true } },
        },
      }),
    );
    return { items: tasks };
  });

  app.post("/v1/admin/fulfillment-tasks/:taskId/manual-deliver", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "orders.manage");
    const params = z.object({ taskId: z.string().min(1).max(128) }).parse(req.params);
    const body = z.object({ content: z.string().trim().min(1).max(5000) }).parse(req.body);
    const task = await completeManualFulfillment(prisma, config, tenant, params.taskId, body.content, auth.user.id);
    await processResellerOrder(prisma, tenant, task.orderId);
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "fulfillment.manual_delivered", "FulfillmentTask", task.id);
    return task;
  });

  app.post("/v1/admin/fulfillment-tasks/:taskId/retry", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "orders.manage");
    const params = z.object({ taskId: z.string().min(1).max(128) }).parse(req.params);
    const task = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const value = await tx.fulfillmentTask.findFirst({ where: { id: params.taskId, tenantId: tenant.id } });
      if (!value) throw notFound("履约任务不存在");
      return tx.fulfillmentTask.update({
        where: { id: value.id },
        data: { status: "PENDING", attempts: 0, lastError: null, nextRetryAt: null },
      });
    });
    const result = await processPaidOrderFulfillment(prisma, config, tenant, task.orderId);
    await processResellerOrder(prisma, tenant, task.orderId);
    return { task, result };
  });

  app.get("/v1/admin/card-keys/summary", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "products.read");
    const groups = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.cardKey.groupBy({
        by: ["productId", "variantId", "status"],
        where: { tenantId: tenant.id },
        _count: { _all: true },
      }),
    );
    const products = await withTenantTransaction(prisma, tenant.id, (tx) => tx.product.findMany({ where: { tenantId: tenant.id }, select: { id: true, name: true, sku: true } }));
    return { items: groups.map((group) => ({ ...group, productName: products.find((item) => item.id === group.productId)?.name ?? group.productId, sku: products.find((item) => item.id === group.productId)?.sku ?? "" })) };
  });


  app.post("/v1/admin/card-keys/delete-unused", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "products.manage");
    const body = z.object({ productId: z.string().min(1).max(128) }).parse(req.body);
    const result = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const deleted = await tx.cardKey.deleteMany({
        where: { tenantId: tenant.id, productId: body.productId, status: "AVAILABLE", orderItemId: null },
      });
      const variants = await tx.productVariant.findMany({
        where: { tenantId: tenant.id, productId: body.productId },
        select: { id: true },
      });
      await syncCardKeyStock(tx, tenant.id, body.productId, null);
      for (const variant of variants) {
        await syncCardKeyStock(tx, tenant.id, body.productId, variant.id);
      }
      return deleted;
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "card_keys.deleted_unused", "Product", body.productId, { count: result.count });
    return { deleted: result.count };
  });

  app.post("/v1/admin/card-keys/import", async (req, reply) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "products.manage");
    const body = cardKeyImportSchema.parse(req.body);
    const result = await withTenantTransaction(prisma, tenant.id, (tx) =>
      importCardKeys(tx, config, tenant.id, body),
    );
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "card_keys.imported", "Product", body.productId, result);
    return reply.code(201).send(result);
  });

  app.post("/v1/admin/card-keys/generate", async (req, reply) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "products.manage");
    const body = z.object({
      productId: z.string().min(1).max(128),
      variantId: z.string().min(1).max(128).optional(),
      quantity: z.number().int().min(1).max(1000),
      prefix: z.string().trim().max(20).regex(/^[A-Za-z0-9_-]*$/, "前缀只能包含字母、数字、连字符和下划线").optional(),
      length: z.number().int().min(8).max(64).default(16),
      charset: z.enum(["UPPER_DIGITS", "LETTERS_DIGITS", "DIGITS", "HEX"]).default("UPPER_DIGITS"),
      groupSize: z.number().int().min(0).max(16).default(4),
      separator: z.enum(["-", "_", ""]).default("-"),
      avoidAmbiguous: z.boolean().default(true),
      expiresAt: z.string().datetime().optional(),
      exportOnce: z.boolean().default(false),
    }).parse(req.body);
    const result = await withTenantTransaction(prisma, tenant.id, (tx) =>
      generateCardKeys(tx, config, tenant.id, body),
    );
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "card_keys.generated", "Product", body.productId, {
      generated: result.generated,
      prefix: body.prefix ?? null,
      length: body.length,
      charset: body.charset,
      exportedOnce: body.exportOnce,
    });
    return reply.code(201).send(result);
  });

  app.post("/v1/admin/digital-assets", async (req, reply) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "products.manage");
    const body = z
      .object({
        productId: z.string().min(1).max(128),
        name: z.string().trim().min(1).max(200),
        storageUrl: z.string().url().max(2000).optional(),
        storageAssetId: z.string().min(1).max(128).optional(),
        mimeType: z.string().trim().max(120).optional(),
        sizeBytes: z.number().int().nonnegative().optional(),
        active: z.boolean().default(true),
      })
      .parse(req.body);
    const asset = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const product = await tx.product.findFirst({ where: { id: body.productId, tenantId: tenant.id } });
      if (!product) throw notFound("商品不存在");
      let storageAsset = null;
      if (body.storageAssetId) {
        storageAsset = await tx.storageAsset.findFirst({
          where: { id: body.storageAssetId, tenantId: tenant.id, status: "READY" },
        });
        if (!storageAsset) throw notFound("存储文件不存在或尚未上传完成");
      }
      if (!storageAsset && !body.storageUrl) {
        throw new AppError(400, "DIGITAL_ASSET_SOURCE_REQUIRED", "请提供 storageAssetId 或 storageUrl");
      }
      return tx.digitalAsset.create({
        data: {
          tenantId: tenant.id,
          productId: body.productId,
          name: body.name,
          storageUrl: body.storageUrl ?? `storage://${storageAsset!.id}`,
          storageAssetId: storageAsset?.id,
          mimeType: body.mimeType ?? storageAsset?.contentType,
          sizeBytes: body.sizeBytes ?? storageAsset?.sizeBytes,
          active: body.active,
        },
      });
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "digital_asset.created", "DigitalAsset", asset.id);
    return reply.code(201).send(asset);
  });

  app.get("/v1/admin/shipments", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "orders.read");
    const shipments = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.shipment.findMany({
        where: { tenantId: tenant.id },
        orderBy: { createdAt: "desc" },
        take: 100,
        include: { order: { select: { orderNo: true, email: true, shippingAddress: true } } },
      }),
    );
    return { items: shipments };
  });

  app.patch("/v1/admin/shipments/:shipmentId", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "orders.manage");
    const params = z.object({ shipmentId: z.string().min(1).max(128) }).parse(req.params);
    const body = z
      .object({
        carrier: z.string().trim().max(120).optional(),
        trackingNumber: z.string().trim().max(160).optional(),
        status: z.enum(["SHIPPED", "IN_TRANSIT", "DELIVERED", "RETURNED", "CANCELLED"]),
      })
      .parse(req.body);
    const shipment = await updateShipment(prisma, tenant, params.shipmentId, body);
    await processResellerOrder(prisma, tenant, shipment.orderId);
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "shipment.updated", "Shipment", shipment.id, {
      status: shipment.status,
      carrier: shipment.carrier,
    });
    return shipment;
  });

  app.get("/v1/admin/suppliers", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "orders.read");
    const suppliers = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.supplier.findMany({
        where: { tenantId: tenant.id },
        orderBy: { createdAt: "asc" },
        include: { products: { orderBy: { createdAt: "asc" } } },
      }),
    );
    return {
      items: suppliers.map(({ encryptedSecret, ...supplier }) => ({
        ...supplier,
        hasSecret: Boolean(encryptedSecret),
      })),
    };
  });

  app.post("/v1/admin/suppliers", async (req, reply) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const body = supplierSchema.parse(req.body);
    if (body.type === "MOCK" && config.nodeEnv === "production" && body.enabled) {
      throw badRequest("生产环境不能启用 Mock 供应商");
    }
    const supplier = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.supplier.create({
        data: {
          tenantId: tenant.id,
          code: body.code,
          name: body.name,
          type: body.type,
          enabled: body.enabled,
          baseUrl: body.baseUrl,
          config: body.config as never,
          encryptedSecret: body.secret ? encryptSecret(body.secret, config.dataEncryptionKeyring, "supplier-secret") : null,
        },
      }),
    );
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "supplier.created", "Supplier", supplier.id, {
      code: supplier.code,
      type: supplier.type,
      enabled: supplier.enabled,
    });
    const { encryptedSecret, ...safeSupplier } = supplier;
    return reply.code(201).send({ ...safeSupplier, hasSecret: Boolean(encryptedSecret) });
  });

  app.post("/v1/admin/suppliers/:supplierId/sync-products", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "products.manage");
    const params = z.object({ supplierId: z.string().min(1).max(128) }).parse(req.params);
    const supplier = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.supplier.findFirst({ where: { id: params.supplierId, tenantId: tenant.id } }),
    );
    if (!supplier) throw notFound("供应商不存在");
    const adapter = supplier.type === "MOCK" ? new MockSupplierAdapter() : new GenericSupplierAdapter();
    const snapshots = await adapter.syncProducts();
    const synced = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      let count = 0;
      for (const snapshot of snapshots) {
        await tx.supplierProduct.upsert({
          where: {
            tenantId_supplierId_supplierSku: {
              tenantId: tenant.id,
              supplierId: supplier.id,
              supplierSku: snapshot.supplierSku,
            },
          },
          update: {
            name: snapshot.name,
            costMinor: snapshot.costMinor,
            currency: snapshot.currency,
            stock: snapshot.stock,
            active: true,
            lastSyncedAt: new Date(),
          },
          create: {
            tenantId: tenant.id,
            supplierId: supplier.id,
            supplierSku: snapshot.supplierSku,
            name: snapshot.name,
            costMinor: snapshot.costMinor,
            currency: snapshot.currency,
            stock: snapshot.stock,
            active: true,
            lastSyncedAt: new Date(),
          },
        });
        count += 1;
      }
      return count;
    });
    return { ok: true, synced };
  });

  app.post("/v1/admin/supplier-products", async (req, reply) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "products.manage");
    const body = z
      .object({
        supplierId: z.string().min(1).max(128),
        localProductId: z.string().min(1).max(128).optional(),
        supplierSku: z.string().trim().min(1).max(160),
        name: z.string().trim().min(1).max(200),
        costMinor: z.number().int().nonnegative(),
        currency: z.string().trim().toUpperCase().length(3).default("CNY"),
        stock: z.number().int().nonnegative().nullable().optional(),
        active: z.boolean().default(true),
      })
      .parse(req.body);
    const supplierProduct = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const supplier = await tx.supplier.findFirst({ where: { id: body.supplierId, tenantId: tenant.id } });
      if (!supplier) throw notFound("供应商不存在");
      if (body.localProductId) {
        const product = await tx.product.findFirst({ where: { id: body.localProductId, tenantId: tenant.id } });
        if (!product) throw notFound("本地商品不存在");
      }
      return tx.supplierProduct.upsert({
        where: {
          tenantId_supplierId_supplierSku: {
            tenantId: tenant.id,
            supplierId: body.supplierId,
            supplierSku: body.supplierSku,
          },
        },
        update: body,
        create: { tenantId: tenant.id, ...body, lastSyncedAt: new Date() },
      });
    });
    return reply.code(201).send(supplierProduct);
  });

  app.get("/v1/admin/supplier-orders", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "orders.read");
    const orders = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.supplierOrder.findMany({
        where: { tenantId: tenant.id },
        orderBy: { createdAt: "desc" },
        take: 100,
        include: {
          supplier: { select: { code: true, name: true } },
          supplierProduct: { select: { supplierSku: true, name: true } },
          order: { select: { orderNo: true } },
        },
      }),
    );
    return { items: orders };
  });

  app.post("/internal/shipments/callback", async (req) => {
    if (!internalSecretMatches(req.headers["x-llx-internal-secret"], config.workerInternalSecret)) {
      throw new AppError(401, "UNAUTHORIZED", "物流回调未授权");
    }
    const tenant = await resolveTenant(req, prisma, config);
    const body = z
      .object({
        trackingNumber: z.string().trim().min(1).max(80),
        status: z.enum(["PENDING", "SHIPPED", "IN_TRANSIT", "DELIVERED"]),
        carrier: z.string().trim().max(80).optional(),
        event: z.string().trim().max(500).optional(),
        occurredAt: z.string().datetime().optional(),
      })
      .parse(req.body);
    const shipment = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.shipment.findFirst({
        where: { tenantId: tenant.id, trackingNumber: body.trackingNumber },
        include: { order: true },
      });
      if (!existing) throw notFound("物流单不存在");
      const previousDetail = existing.detail && typeof existing.detail === "object" && !Array.isArray(existing.detail)
        ? existing.detail as Record<string, unknown>
        : {};
      const events = Array.isArray(previousDetail.events) ? previousDetail.events : [];
      const updated = await tx.shipment.update({
        where: { id: existing.id },
        data: {
          carrier: body.carrier ?? existing.carrier,
          status: body.status,
          shippedAt: body.status === "PENDING" ? existing.shippedAt : existing.shippedAt ?? new Date(body.occurredAt ?? Date.now()),
          deliveredAt: body.status === "DELIVERED" ? new Date(body.occurredAt ?? Date.now()) : existing.deliveredAt,
          detail: {
            ...previousDetail,
            events: [...events, { status: body.status, event: body.event, occurredAt: body.occurredAt ?? new Date().toISOString() }],
          },
        },
      });
      if (body.status === "DELIVERED" && existing.order.status !== "FULFILLED") {
        await tx.order.update({ where: { id: existing.orderId }, data: { status: "FULFILLED" } });
        await tx.orderEvent.create({
          data: {
            tenantId: tenant.id,
            orderId: existing.orderId,
            fromStatus: existing.order.status,
            toStatus: "FULFILLED",
            actorType: "SYSTEM",
            reason: "物流已送达",
          },
        });
      }
      await tx.outboxEvent.create({
        data: {
          tenantId: tenant.id,
          aggregateType: "ORDER",
          aggregateId: existing.orderId,
          eventType: "shipment.updated",
          payload: { orderId: existing.orderId, trackingNumber: body.trackingNumber, status: body.status, event: body.event },
        },
      });
      return updated;
    });
    return { shipment };
  });
}
