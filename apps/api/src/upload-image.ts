import { MAX_IMAGE_BYTES, MAX_IMAGE_DIMENSION, MAX_IMAGE_PIXELS, normalizeContentType } from "./storage-service.js";
import { AppError } from "./errors.js";

/**
 * 图片安全解码与重编码（sharp 已作为 @llx/api 直接依赖声明）。
 *
 * - 解码前以文件头尺寸/帧数做像素上限判定，解码时再以 sharp
 *   limitInputPixels 强制同一上限（防解压炸弹在解码期吃满内存）；
 * - 元数据（EXIF/GPS/注释等）默认不保留，重编码产物不带原始附加段；
 * - 自动按 EXIF 方向旋转后剥离方向标记；
 * - 解码失败、格式与声明不一致、产物超限一律拒绝（fail-closed）；
 * - sharp 原生模块加载失败抛 503，图片不得绕过重编码进入 READY。
 */

export interface ReencodedImage {
  body: Buffer;
  contentType: string;
  width: number;
  height: number;
  pages: number;
}

/** 纯函数像素闸门：单边、总像素（含动画帧）任一超限即拒绝。 */
export function assertImagePixelLimit(width: number, height: number, pages = 1): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new AppError(400, "FILE_CONTENT_INVALID", "图片尺寸无效");
  }
  if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) {
    throw new AppError(400, "IMAGE_DIMENSIONS_TOO_LARGE", "图片单边尺寸超过上限");
  }
  const frames = Math.max(1, Math.floor(pages) || 1);
  if (width * height * frames > MAX_IMAGE_PIXELS) {
    throw new AppError(400, "IMAGE_DIMENSIONS_TOO_LARGE", "图片像素总数（含动画帧）超过上限");
  }
}

const FORMAT_BY_CONTENT_TYPE: Record<string, string[]> = {
  "image/jpeg": ["jpeg"],
  "image/png": ["png"],
  "image/webp": ["webp"],
  "image/gif": ["gif"],
  // sharp/libvips 把 AVIF 报告为 heif 容器格式。
  "image/avif": ["heif", "avif"],
};

type SharpFactory = typeof import("sharp").default;

let sharpPromise: Promise<SharpFactory> | null = null;
async function loadSharp(): Promise<SharpFactory> {
  sharpPromise ??= import("sharp")
    .then((mod) => mod.default)
    .catch(() => {
      sharpPromise = null;
      throw new AppError(
        503,
        "IMAGE_REENCODE_UNAVAILABLE",
        "图片处理组件不可用，上传暂未完成，请稍后重试",
      );
    });
  return sharpPromise;
}

export async function reencodeImageBuffer(
  input: Buffer,
  declaredContentType: string,
): Promise<ReencodedImage> {
  const contentType = normalizeContentType(declaredContentType);
  const expectedFormats = FORMAT_BY_CONTENT_TYPE[contentType];
  if (!expectedFormats) {
    throw new AppError(400, "INVALID_IMAGE_TYPE", "图片仅支持 JPEG、PNG、WebP、GIF 或 AVIF");
  }
  if (input.length === 0 || input.length > MAX_IMAGE_BYTES) {
    throw new AppError(400, "IMAGE_TOO_LARGE", "图片不能超过 10 MB");
  }
  const sharp = await loadSharp();

  let metadata;
  try {
    metadata = await sharp(input, { limitInputPixels: MAX_IMAGE_PIXELS }).metadata();
  } catch {
    throw new AppError(400, "FILE_CONTENT_INVALID", "图片解码失败，已拒绝");
  }
  if (!metadata.format || !expectedFormats.includes(metadata.format)) {
    throw new AppError(400, "FILE_TYPE_MISMATCH", "图片真实格式与声明不一致，已拒绝");
  }
  const width = metadata.width ?? 0;
  // 动画图 metadata.height 为单帧高、pageHeight 亦然；pages 为帧数。
  const height = metadata.pageHeight ?? metadata.height ?? 0;
  const pages = metadata.pages ?? 1;
  assertImagePixelLimit(width, height, pages);

  try {
    const animated = pages > 1;
    let pipeline = sharp(input, {
      limitInputPixels: MAX_IMAGE_PIXELS,
      animated,
      failOn: "error",
    });
    // 动画图不做方向旋转（EXIF 方向仅静态图有意义）；静态图先旋转再剥离元数据。
    if (!animated) pipeline = pipeline.rotate();
    // 不调用 withMetadata：EXIF/GPS/ICC/注释等一律不带入产物。
    switch (contentType) {
      case "image/jpeg":
        pipeline = pipeline.jpeg({ quality: 90, mozjpeg: true });
        break;
      case "image/png":
        pipeline = pipeline.png({ compressionLevel: 9 });
        break;
      case "image/webp":
        pipeline = pipeline.webp({ quality: 90 });
        break;
      case "image/gif":
        pipeline = pipeline.gif();
        break;
      case "image/avif":
        pipeline = pipeline.avif({ quality: 60 });
        break;
    }
    const body = await pipeline.toBuffer();
    if (body.length === 0 || body.length > MAX_IMAGE_BYTES) {
      throw new AppError(400, "IMAGE_TOO_LARGE", "图片重编码后超过 10 MB，已拒绝");
    }
    return { body, contentType, width, height, pages };
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(400, "FILE_CONTENT_INVALID", "图片解码或重编码失败，已拒绝");
  }
}
