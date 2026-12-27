import { createHash } from "node:crypto";
import type { PrismaClient, StorageAsset, UserAvatarAsset } from "@prisma/client";
import type { ApiConfig } from "./config.js";
import { withTenantTransaction, withUserTransaction } from "./db.js";
import { AppError } from "./errors.js";
import {
  deleteStoredObject,
  imageContentTypes,
  openStoredObjectStream,
  publicAssetUrl,
  publicAvatarAssetUrl,
  readStoredObjectBytes,
  replaceStoredObject,
  verifyStoredObject,
} from "./storage-service.js";
import { reencodeImageBuffer } from "./upload-image.js";
import { assertUploadScanPassed, isUploadScanRequired } from "./upload-scan.js";

/**
 * 上传完成阶段的服务端复核（店铺存储资产与用户头像资产共用）：
 * - 魔数/结构校验以真实内容为准，声明类型不被信任；
 * - 病毒扫描必需时 fail-closed：组件不可用（503）资产停留 PENDING_SCAN
 *   隔离待重试，绝不放行 READY；
 * - 图片解码重编码剥离 EXIF 等元数据，扫描产物后才原子替换对象；
 * - 内容不合格（400）标记 REJECTED 并删除对象，资产行保留作审计；
 * - 店铺资产更新走租户事务、头像资产更新走用户事务（RLS 上下文），
 *   禁止裸 client 更新。
 */
const RETRYABLE_CODES = new Set([
  "UPLOAD_SCAN_NOT_CONFIGURED",
  "UPLOAD_SCAN_UNAVAILABLE",
  "IMAGE_REENCODE_UNAVAILABLE",
]);

interface FinalizableAsset {
  id: string;
  objectKey: string;
  originalName: string;
  contentType: string;
  sizeBytes: number;
  sha256: string | null;
  status: string;
  scanStatus?: string;
}

interface FinalizedFields {
  status: string;
  scanStatus: string;
  contentType: string;
  sizeBytes: number;
  sha256: string | null;
  publicUrl: string | null;
}

async function finalizeImageAsset<T extends FinalizableAsset>(input: {
  config: ApiConfig;
  asset: T;
  kind: string;
  publicUrl: string | null;
  persist: (fields: FinalizedFields) => Promise<T>;
}): Promise<T> {
  const { config, asset } = input;
  if (asset.status === "REJECTED" || asset.status === "REVOKED") {
    throw new AppError(400, "UPLOAD_REJECTED", "该文件已被安全校验拒绝，请重新上传");
  }
  if (asset.status === "READY") return asset;
  try {
    // S3 直传同样在此读回头/尾（图片整文件，上限 10 MB）做魔数复核，
    // 预签名直传不能绕过内容校验直接变 READY。
    const verified = await verifyStoredObject(config, { ...asset, kind: input.kind });
    const isImage =
      input.kind === "IMAGE" || imageContentTypes.has(verified.detectedContentType);
    const canReencode = isImage && config.imageReencodeEnabled !== false;
    const scanRequired = isUploadScanRequired(config);
    const scannerConfigured = Boolean(config.clamavHost?.trim());
    let scanStatus = "NOT_SCANNED";
    if (scanRequired && scannerConfigured) {
      // 扫描器已配置：先扫描原始文件，再解码；不可用/超时/命中一律失败关闭。
      await assertUploadScanPassed(config, () =>
        openStoredObjectStream(config, asset.objectKey),
      );
      scanStatus = "SCANNED_OK";
    } else if (scanRequired && !canReencode) {
      // 非图片（或图片重编码被关闭）且扫描器未配置：fail-closed。
      await assertUploadScanPassed(config, () =>
        openStoredObjectStream(config, asset.objectKey),
      );
    }
    let finalSizeBytes = asset.sizeBytes;
    let finalSha256 = verified.sha256 ?? asset.sha256;
    if (canReencode) {
      // 图片解码重编码：魔数已复核，像素上限、剥离 EXIF 等元数据；失败即拒绝。
      const original = await readStoredObjectBytes(config, asset.objectKey, asset.sizeBytes);
      const reencoded = await reencodeImageBuffer(original, verified.detectedContentType);
      if (scanRequired && scannerConfigured) {
        async function* singleChunk() {
          yield reencoded.body;
        }
        await assertUploadScanPassed(config, async () => singleChunk());
      } else if (scanStatus !== "SCANNED_OK") {
        // 明确标记未扫描，不冒充已杀毒；产物为重编码后的新图片字节。
        scanStatus = "UNSCANNED_REENCODED";
      }
      await replaceStoredObject(config, asset.objectKey, reencoded.body, reencoded.contentType);
      finalSizeBytes = reencoded.body.length;
      finalSha256 = createHash("sha256").update(reencoded.body).digest("hex");
    }
    return await input.persist({
      status: "READY",
      scanStatus,
      // 以检测到的真实类型为准落库，声明类型不再被信任；
      // 图片大小/哈希为重编码产物的实际值。
      contentType: verified.detectedContentType,
      sizeBytes: finalSizeBytes,
      sha256: finalSha256,
      // 私有资产（visibility=PRIVATE）publicUrl 恒为 null，
      // 只能经授权接口换取短时签名下载地址。
      publicUrl: input.publicUrl,
    });
  } catch (error) {
    if (error instanceof AppError && RETRYABLE_CODES.has(error.code)) {
      await input
        .persist({
          status: "PENDING_SCAN",
          scanStatus: asset.scanStatus ?? "NOT_SCANNED",
          contentType: asset.contentType,
          sizeBytes: asset.sizeBytes,
          sha256: asset.sha256,
          publicUrl: null,
        })
        .catch(() => undefined);
    } else if (error instanceof AppError && error.code !== "UPLOAD_NOT_FOUND") {
      // 内容不合格（含命中病毒扫描）：标记拒绝并删除对象，保留资产行作审计。
      await input
        .persist({
          status: "REJECTED",
          scanStatus: asset.scanStatus ?? "NOT_SCANNED",
          contentType: asset.contentType,
          sizeBytes: asset.sizeBytes,
          sha256: asset.sha256,
          publicUrl: null,
        })
        .catch(() => undefined);
      await deleteStoredObject(config, asset.objectKey).catch(() => undefined);
    }
    throw error;
  }
}

export async function finalizeStorageAsset(
  prisma: PrismaClient,
  config: ApiConfig,
  asset: StorageAsset,
): Promise<StorageAsset> {
  return finalizeImageAsset({
    config,
    asset,
    kind: asset.kind,
    publicUrl: publicAssetUrl(config, asset),
    persist: (fields) =>
      withTenantTransaction(prisma, asset.tenantId, (tx) =>
        tx.storageAsset.update({ where: { id: asset.id }, data: fields }),
      ),
  });
}

/**
 * 个人头像完成校验：与商品图片同一安全链路，资产归属用户本人，
 * 总部管理员无店铺上下文同样可用。READY 前 publicUrl 恒为 null，
 * 公开接口也只放行 READY 行。
 */
export async function finalizeUserAvatarAsset(
  prisma: PrismaClient,
  config: ApiConfig,
  asset: UserAvatarAsset,
): Promise<UserAvatarAsset> {
  return finalizeImageAsset({
    config,
    asset,
    kind: "IMAGE",
    publicUrl: publicAvatarAssetUrl(config, asset),
    persist: (fields) =>
      withUserTransaction(prisma, asset.userId, (tx) =>
        tx.userAvatarAsset.update({ where: { id: asset.id }, data: fields }),
      ),
  });
}
