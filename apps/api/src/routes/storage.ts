import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { assertCsrf, requireTenantPermission, requireUser } from "../auth.js";
import type { ApiConfig } from "../config.js";
import { withTenantTransaction, withUserTransaction } from "../db.js";
import { AppError, conflict, notFound } from "../errors.js";
import {
  buildObjectKey,
  createDownloadUrl,
  createUploadUrl,
  deleteStoredObject,
  imageContentTypes,
  MAX_FILE_BYTES,
  MAX_IMAGE_BYTES,
  MAX_LOCAL_UPLOAD_CONCURRENT,
  mockObjectSize,
  normalizeContentType,
  publicAssetUrl,
  readMockObjectStream,
  safeFileResponseHeaders,
  sanitizeFilename,
  UploadConcurrencyLimiter,
  useLocalStorage,
  validateFileContent,
  validateUpload,
  verifyMockUpload,
  writeMockObjectStream,
} from "../storage-service.js";
import { finalizeStorageAsset } from "../storage-finalize.js";
import { resolveTenant } from "../tenant.js";

/** 本地上传并发闸门：流式落盘后单请求内存与文件大小无关，仍限制同时占用。 */
const localUploadLimiter = new UploadConcurrencyLimiter(MAX_LOCAL_UPLOAD_CONCURRENT);

export function registerStorageRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  config: ApiConfig,
): void {
  // 未知 Content-Type 一律按流处理，禁止把请求体整份缓冲进内存。
  // 此前 parseAs:"buffer" + 200 MB 上限意味着每个并发上传可占用约 200 MB
  // 堆内存，少量并发即可打满进程；现在本地上传边收边写临时文件，
  // 只保留头/尾嗅探缓冲。JSON 等已知类型仍走各自的解析器。
  // Fastify 约定：不指定 parseAs 时解析器收到原始请求流。
  app.addContentTypeParser(
    "*",
    { bodyLimit: MAX_FILE_BYTES },
    (_req, body, done) => done(null, body),
  );

  app.get("/v1/admin/storage/assets", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    await requireTenantPermission(prisma, tenant, auth, "products.read");
    const items = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.storageAsset.findMany({
        where: { tenantId: tenant.id },
        orderBy: { createdAt: "desc" },
        take: 100,
      }),
    );
    return { items };
  });

  app.post("/v1/admin/storage/uploads", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    await requireTenantPermission(prisma, tenant, auth, "products.manage");
    const body = z
      .object({
        kind: z.enum(["IMAGE", "DIGITAL_FILE", "OTHER"]),
        filename: z.string().trim().min(1).max(255),
        contentType: z.string().trim().min(1).max(120),
        sizeBytes: z.number().int().positive(),
        visibility: z.enum(["PUBLIC", "PRIVATE"]).optional(),
      })
      .parse(req.body);
    const contentType = normalizeContentType(body.contentType);
    const visibility = body.visibility ?? (body.kind === "IMAGE" ? "PUBLIC" : "PRIVATE");
    // 声明阶段先拦截类型/扩展名/大小/公开范围；真实内容在上传与完成时按魔数复核。
    validateUpload({ ...body, contentType, visibility });
    const filename = sanitizeFilename(body.filename);
    const asset = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.storageAsset.create({
        data: {
          tenantId: tenant.id,
          kind: body.kind,
          visibility,
          status: "PENDING",
          bucket: useLocalStorage(config) ? "local-storage" : config.s3Bucket,
          objectKey: buildObjectKey({ tenantId: tenant.id, kind: body.kind, filename }),
          originalName: filename,
          contentType,
          sizeBytes: body.sizeBytes,
          createdById: auth.user.id,
        },
      }),
    );
    const uploadUrl = await createUploadUrl(config, asset);
    return { asset, uploadUrl, method: "PUT", expiresInSeconds: 900 };
  });

  app.post("/v1/admin/storage/assets/:assetId/complete", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    await requireTenantPermission(prisma, tenant, auth, "products.manage");
    const params = z.object({ assetId: z.string().min(1).max(128) }).parse(req.params);
    const asset = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.storageAsset.findFirst({ where: { id: params.assetId, tenantId: tenant.id } }),
    );
    if (!asset) throw notFound("存储资产不存在");
    // 魔数复核/扫描/重编码与客户扫码截图共用同一完成流程（storage-finalize）。
    const updated = await finalizeStorageAsset(prisma, config, asset);
    return { asset: updated };
  });

  app.delete("/v1/admin/storage/assets/:assetId", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    await requireTenantPermission(prisma, tenant, auth, "products.manage");
    const params = z.object({ assetId: z.string().min(1).max(128) }).parse(req.params);
    const asset = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const found = await tx.storageAsset.findFirst({
        where: { id: params.assetId, tenantId: tenant.id },
        include: { digitalAssets: { select: { id: true } } },
      });
      return found;
    });
    if (!asset) throw notFound("存储资产不存在");
    if (asset.digitalAssets.length > 0) {
      throw conflict("该文件正在被数字商品使用，不能删除");
    }
    await deleteStoredObject(config, asset.objectKey);
    await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.storageAsset.delete({ where: { id: asset.id } }),
    );
    return { ok: true };
  });

  app.put("/v1/storage/mock-upload/:assetId", async (req) => {
    if (!useLocalStorage(config)) throw notFound("接口不存在");
    const params = z.object({ assetId: z.string().min(1).max(128) }).parse(req.params);
    const query = z.object({ token: z.string().min(1) }).parse(req.query);
    if (!verifyMockUpload(config, params.assetId, query.token)) {
      throw new AppError(401, "INVALID_UPLOAD_TOKEN", "上传令牌无效或已过期");
    }
    // 店铺资产与个人头像资产共用本地直传入口：令牌验签后按 id 查行，
    // 头像资产归属用户本人（总部无店铺也可上传），店铺资产归属租户。
    const storageAsset = await prisma.storageAsset.findUnique({ where: { id: params.assetId } });
    const avatarAsset = storageAsset
      ? null
      : await prisma.userAvatarAsset.findUnique({ where: { id: params.assetId } });
    const asset = storageAsset ?? (avatarAsset ? { ...avatarAsset, kind: "IMAGE", visibility: "PUBLIC" } : null);
    if (!asset) throw notFound("存储资产不存在");
    const updateAsset = async (data: { contentType?: string; sha256?: string; status?: string; publicUrl?: string | null }) => {
      if (avatarAsset) {
        await withUserTransaction(prisma, avatarAsset.userId, (tx) =>
          tx.userAvatarAsset.update({ where: { id: avatarAsset.id }, data }),
        );
      } else if (storageAsset) {
        await withTenantTransaction(prisma, storageAsset.tenantId, (tx) =>
          tx.storageAsset.update({ where: { id: storageAsset.id }, data }),
        );
      }
    };
    // PENDING_SCAN 表示对象已落盘等待扫描/完成复核：禁止再覆盖写入，
    // 否则完成阶段校验的对象与最终 READY 对象可能不一致（竞态替换）。
    // 扫描恢复走 complete 重试，不走重新上传；需换文件请新建资产。
    if (["REJECTED", "READY", "REVOKED", "PENDING_SCAN"].includes(asset.status)) {
      throw conflict("该上传已结束或正在安全校验，不能重复写入");
    }
    const declaredContentType = normalizeContentType(String(req.headers["content-type"] ?? ""));
    if (declaredContentType && declaredContentType !== normalizeContentType(asset.contentType)) {
      throw new AppError(400, "FILE_TYPE_MISMATCH", "上传 Content-Type 与声明不一致");
    }
    const contentLength = Number(req.headers["content-length"]);
    if (Number.isFinite(contentLength) && contentLength !== asset.sizeBytes) {
      throw new AppError(400, "UPLOAD_SIZE_MISMATCH", "上传文件大小与声明不一致");
    }
    if (!localUploadLimiter.tryAcquire()) {
      throw new AppError(429, "UPLOAD_BUSY", "同时上传的文件过多，请稍后重试");
    }
    try {
      const isImage = asset.kind === "IMAGE" || imageContentTypes.has(normalizeContentType(asset.contentType));
      const body = req.body as AsyncIterable<Buffer>;
      if (!body || typeof body[Symbol.asyncIterator] !== "function") {
        throw new AppError(400, "UPLOAD_BODY_INVALID", "上传请求体无效");
      }
      let detectedContentType = asset.contentType;
      const result = await writeMockObjectStream(config, asset.objectKey, body, {
        expectedSizeBytes: asset.sizeBytes,
        maxBytes: isImage ? MAX_IMAGE_BYTES : MAX_FILE_BYTES,
        collectFull: isImage,
        validate: (streamed) => {
          const detected = validateFileContent({
            kind: asset.kind,
            declaredContentType: asset.contentType,
            filename: asset.originalName,
            head: streamed.head,
            tail: streamed.tail,
            sizeBytes: streamed.sizeBytes,
            full: streamed.full,
          });
          detectedContentType = detected.contentType;
        },
      });
      await updateAsset({ contentType: detectedContentType, sha256: result.sha256 }).catch(() => undefined);
      return { ok: true, sizeBytes: result.sizeBytes, sha256: result.sha256 };
    } catch (error) {
      if (error instanceof AppError && error.code !== "UPLOAD_BUSY") {
        // 内容校验失败的资产标记拒绝，临时文件已由流式写入清理，
        // 不能再用同一资产完成上传。
        await updateAsset({ status: "REJECTED", publicUrl: null }).catch(() => undefined);
      }
      throw error;
    } finally {
      localUploadLimiter.release();
    }
  });

  app.get("/v1/storage/public/:assetId", async (req, reply) => {
    const params = z.object({ assetId: z.string().min(1).max(128) }).parse(req.params);
    const asset = await prisma.storageAsset.findFirst({
      where: { id: params.assetId, visibility: "PUBLIC", status: "READY" },
    });
    if (!asset) throw notFound("文件不存在");
    // 公开资产只应是已校验图片；历史遗留的非图片公开资产按附件降级。
    const headers = safeFileResponseHeaders(asset);
    if (!useLocalStorage(config) && config.s3PublicBaseUrl) {
      // 跳转后响应头由对象存储/CDN 决定，必须在存储侧配置
      // nosniff 与 CSP（见上传安全报告的部署要求）。
      for (const [name, value] of Object.entries(headers)) reply.header(name, value);
      return reply.redirect(`${config.s3PublicBaseUrl}/${asset.objectKey}`);
    }
    if (!useLocalStorage(config)) {
      return reply.redirect(await createDownloadUrl(config, asset));
    }
    const size = await mockObjectSize(config, asset.objectKey);
    if (size === null) throw notFound("文件不存在");
    for (const [name, value] of Object.entries(headers)) reply.header(name, value);
    return reply.header("content-length", String(size)).send(readMockObjectStream(config, asset.objectKey));
  });

  app.get("/v1/storage/public-avatar/:assetId", async (req, reply) => {
    const params = z.object({ assetId: z.string().min(1).max(128) }).parse(req.params);
    // 只有完成魔数/扫描/重编码进入 READY 的头像可公开读取；
    // PENDING/PENDING_SCAN/REJECTED 一律 404，不泄露处理状态。
    const asset = await prisma.userAvatarAsset.findFirst({
      where: { id: params.assetId, status: "READY" },
    });
    if (!asset) throw notFound("文件不存在");
    const headers = safeFileResponseHeaders({ ...asset, visibility: "PUBLIC" });
    if (!useLocalStorage(config) && config.s3PublicBaseUrl) {
      for (const [name, value] of Object.entries(headers)) reply.header(name, value);
      return reply.redirect(`${config.s3PublicBaseUrl}/${asset.objectKey}`);
    }
    if (!useLocalStorage(config)) {
      return reply.redirect(
        await createDownloadUrl(config, { ...asset, visibility: "PUBLIC" }),
      );
    }
    const size = await mockObjectSize(config, asset.objectKey);
    if (size === null) throw notFound("文件不存在");
    for (const [name, value] of Object.entries(headers)) reply.header(name, value);
    return reply.header("content-length", String(size)).send(readMockObjectStream(config, asset.objectKey));
  });

  app.get("/v1/storage/private/:assetId", async (req, reply) => {
    if (!useLocalStorage(config)) throw notFound("接口不存在");
    const params = z.object({ assetId: z.string().min(1).max(128) }).parse(req.params);
    const query = z.object({ token: z.string().min(1) }).parse(req.query);
    if (!verifyMockUpload(config, params.assetId, query.token, "download")) {
      throw new AppError(401, "INVALID_DOWNLOAD_TOKEN", "下载令牌无效或已过期");
    }
    const asset = await prisma.storageAsset.findUnique({ where: { id: params.assetId } });
    if (!asset || asset.status !== "READY") throw notFound("文件不存在");
    const size = await mockObjectSize(config, asset.objectKey);
    if (size === null) throw notFound("文件不存在");
    const headers = safeFileResponseHeaders(asset);
    for (const [name, value] of Object.entries(headers)) reply.header(name, value);
    return reply.header("content-length", String(size)).send(readMockObjectStream(config, asset.objectKey));
  });
}
