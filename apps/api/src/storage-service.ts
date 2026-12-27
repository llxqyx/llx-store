import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import type { ApiConfig } from "./config.js";
import { AppError } from "./errors.js";

/**
 * 上传安全边界（详见 docs/P0P1-上传备份CI报告.md 与 docs/上传安全测试报告.md）：
 * - 声明的 contentType / 扩展名一律不可信，必须与文件魔数及结构校验一致；
 * - 图片在完成阶段经 sharp 解码重编码（upload-image.ts，像素上限
 *   MAX_IMAGE_PIXELS、剥离 EXIF 等元数据），失败即拒绝；
 * - 病毒扫描经 ClamAV INSTREAM 接口（upload-scan.ts）fail-closed：
 *   生产默认必需，未配置/不可用/超时时资产停留在 PENDING_SCAN 不得
 *   READY；非生产未启用扫描时 READY 不表示文件无毒，不得宣称已杀毒。
 */

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_FILE_BYTES = 200 * 1024 * 1024;
/** 本地流式上传并发上限：单请求只保留头部嗅探缓冲，仍需限制磁盘/连接占用。 */
export const MAX_LOCAL_UPLOAD_CONCURRENT = 4;
/** 解压炸弹防护：图片像素与单边尺寸上限（仅按文件头声明校验）。 */
export const MAX_IMAGE_PIXELS = 40_000_000;
export const MAX_IMAGE_DIMENSION = 12_000;
const SNIFF_BYTES = 64 * 1024;

export const imageContentTypes = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/avif",
]);

/** 非图片文件允许声明的类型；未在此表中的类型（html/svg/脚本/可执行等）一律拒绝。 */
export const fileContentTypes = new Set([
  "application/pdf",
  "application/zip",
  "application/epub+zip",
  "application/gzip",
  "application/x-tar",
  "video/mp4",
  "video/webm",
  "audio/mpeg",
  "audio/wav",
  "audio/x-wav",
  "audio/ogg",
  "text/plain",
  "text/csv",
  "application/octet-stream",
]);

const EXTENSIONS_BY_TYPE: Record<string, string[]> = {
  "image/jpeg": [".jpg", ".jpeg"],
  "image/png": [".png"],
  "image/webp": [".webp"],
  "image/gif": [".gif"],
  "image/avif": [".avif"],
  "application/pdf": [".pdf"],
  "application/zip": [".zip"],
  "application/epub+zip": [".epub"],
  "application/gzip": [".gz", ".gzip"],
  "application/x-tar": [".tar"],
  "video/mp4": [".mp4", ".m4v"],
  "video/webm": [".webm"],
  "audio/mpeg": [".mp3"],
  "audio/wav": [".wav"],
  "audio/x-wav": [".wav"],
  "audio/ogg": [".ogg", ".oga"],
  "text/plain": [".txt", ".md", ".log"],
  "text/csv": [".csv"],
};

/** 无论声明成什么类型都拒绝的扩展名（可执行/脚本/网页）。 */
const DANGEROUS_EXTENSIONS = new Set([
  ".exe", ".dll", ".com", ".msi", ".bat", ".cmd", ".ps1", ".sh", ".bash",
  ".js", ".mjs", ".cjs", ".html", ".htm", ".xhtml", ".svg", ".xml",
  ".php", ".jsp", ".asp", ".aspx", ".py", ".rb", ".pl", ".jar", ".apk",
  ".dmg", ".pkg", ".deb", ".rpm", ".elf", ".scr", ".vbs",
  ".wsf", ".hta", ".reg", ".lnk", ".url", ".swf",
]);

export function normalizeContentType(value: string): string {
  return value.split(";")[0].trim().toLowerCase();
}

export function sanitizeFilename(filename: string): string {
  const base = path.basename(filename).replace(/[^\w.\-()\u4e00-\u9fff ]+/g, "_");
  return base.slice(0, 180) || "file";
}

export function buildObjectKey(input: {
  tenantId: string;
  kind: string;
  filename: string;
}): string {
  const now = new Date();
  const ext = path.extname(input.filename).toLowerCase().slice(0, 12);
  return [
    "tenants",
    input.tenantId,
    input.kind.toLowerCase(),
    String(now.getUTCFullYear()),
    String(now.getUTCMonth() + 1).padStart(2, "0"),
    `${randomUUID()}${ext}`,
  ].join("/");
}

/** 个人头像对象键：归属用户本人，不挂店铺；随机 UUID 防枚举。 */
export function buildUserAvatarObjectKey(input: { userId: string; filename: string }): string {
  const now = new Date();
  const ext = path.extname(input.filename).toLowerCase().slice(0, 12);
  return [
    "users",
    input.userId,
    "avatar",
    String(now.getUTCFullYear()),
    String(now.getUTCMonth() + 1).padStart(2, "0"),
    `${randomUUID()}${ext}`,
  ].join("/");
}

function assertFilenameMatchesType(filename: string, contentType: string): void {
  const lower = filename.toLowerCase();
  const ext = path.extname(lower);
  // 双扩展名伪装（如 file.png.exe / file.exe.png）一律拒绝。
  const stem = ext ? lower.slice(0, -ext.length) : lower;
  const innerExt = path.extname(stem);
  if (innerExt && DANGEROUS_EXTENSIONS.has(innerExt)) {
    throw new AppError(400, "FILE_TYPE_FORBIDDEN", "文件名包含危险的双扩展名");
  }
  if (DANGEROUS_EXTENSIONS.has(ext)) {
    throw new AppError(400, "FILE_TYPE_FORBIDDEN", "不允许上传可执行、脚本或网页文件");
  }
  const allowed = EXTENSIONS_BY_TYPE[contentType];
  if (allowed && !allowed.includes(ext)) {
    throw new AppError(
      400,
      "FILE_EXTENSION_MISMATCH",
      `文件扩展名与声明类型 ${contentType} 不一致`,
    );
  }
  if (contentType === "application/octet-stream" && !ext) {
    throw new AppError(400, "FILE_EXTENSION_MISMATCH", "文件缺少扩展名");
  }
}

export function validateUpload(input: {
  kind: string;
  contentType: string;
  sizeBytes: number;
  filename?: string;
  visibility?: string;
}): void {
  const contentType = normalizeContentType(input.contentType);
  if (input.sizeBytes <= 0 || !Number.isInteger(input.sizeBytes)) {
    throw new AppError(400, "INVALID_FILE_SIZE", "文件大小无效");
  }
  if (input.kind === "IMAGE") {
    if (!imageContentTypes.has(contentType)) {
      throw new AppError(400, "INVALID_IMAGE_TYPE", "图片仅支持 JPEG、PNG、WebP、GIF 或 AVIF");
    }
    if (input.sizeBytes > MAX_IMAGE_BYTES) {
      throw new AppError(400, "IMAGE_TOO_LARGE", "图片不能超过 10 MB");
    }
  } else {
    if (!fileContentTypes.has(contentType) && !imageContentTypes.has(contentType)) {
      throw new AppError(
        400,
        "FILE_TYPE_FORBIDDEN",
        "该文件类型不允许上传（网页、SVG、脚本与可执行文件均被拒绝）",
      );
    }
    if (imageContentTypes.has(contentType) && input.sizeBytes > MAX_IMAGE_BYTES) {
      throw new AppError(400, "IMAGE_TOO_LARGE", "图片不能超过 10 MB");
    }
    if (input.sizeBytes > MAX_FILE_BYTES) {
      throw new AppError(400, "FILE_TOO_LARGE", "文件不能超过 200 MB");
    }
    // 非图片文件禁止公开：公开资产只能是经魔数校验的图片，
    // 避免把任意文件挂到公开域名下分发。
    if (input.visibility === "PUBLIC" && !imageContentTypes.has(contentType)) {
      throw new AppError(400, "PUBLIC_FILE_FORBIDDEN", "只有图片可以公开访问，其他文件必须私有");
    }
    if (contentType === "application/octet-stream" && input.visibility === "PUBLIC") {
      throw new AppError(400, "PUBLIC_FILE_FORBIDDEN", "未知类型文件不能公开访问");
    }
  }
  if (input.filename) assertFilenameMatchesType(input.filename, contentType);
}

/* ------------------------------------------------------------------ */
/* 魔数识别与结构校验                                                  */
/* ------------------------------------------------------------------ */

export interface DetectedFileType {
  contentType: string;
  width?: number;
  height?: number;
}

function startsWith(buf: Buffer, bytes: number[], offset = 0): boolean {
  if (buf.length < offset + bytes.length) return false;
  return bytes.every((byte, index) => buf[offset + index] === byte);
}

function ascii(buf: Buffer, start: number, length: number): string {
  return buf.subarray(start, start + length).toString("ascii");
}

/** 危险内容魔数：可执行、脚本、网页。命中即拒绝，与声明类型无关。 */
export function dangerousContentReason(head: Buffer): string | null {
  if (startsWith(head, [0x4d, 0x5a])) return "Windows 可执行文件（MZ）";
  if (startsWith(head, [0x7f, 0x45, 0x4c, 0x46])) return "ELF 可执行文件";
  const machO = [
    [0xfe, 0xed, 0xfa, 0xce], [0xfe, 0xed, 0xfa, 0xcf],
    [0xce, 0xfa, 0xed, 0xfe], [0xcf, 0xfa, 0xed, 0xfe],
    [0xca, 0xfe, 0xba, 0xbe],
  ];
  if (machO.some((magic) => startsWith(head, magic))) return "Mach-O 可执行文件";
  if (startsWith(head, [0x00, 0x61, 0x73, 0x6d])) return "WebAssembly 模块";
  if (startsWith(head, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
    return "OLE 复合文档（旧 Office/MSI 安装包）";
  }
  // 去掉 BOM 与前导空白后检查文本型危险内容。
  let text = head.subarray(0, 512).toString("utf8");
  text = text.replace(/^\uFEFF/, "").trimStart().toLowerCase();
  if (text.startsWith("#!")) return "脚本文件（shebang）";
  if (
    text.startsWith("<!doctype html") || text.startsWith("<html") ||
    text.startsWith("<svg") || text.startsWith("<?xml") ||
    text.startsWith("<script") || text.startsWith("<xhtml") ||
    text.startsWith("<?php") || text.startsWith("<body") || text.startsWith("<head")
  ) {
    return "网页/SVG/XML 内容";
  }
  return null;
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buf) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function invalid(message: string): AppError {
  return new AppError(400, "FILE_CONTENT_INVALID", message);
}

/** PNG：签名 + 逐块长度/CRC + IHDR 尺寸 + IDAT 存在 + IEND 恰为文件尾（拒绝尾随多语言载荷）。 */
function inspectPng(full: Buffer): DetectedFileType {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (!startsWith(full, signature)) throw invalid("PNG 签名无效");
  let offset = 8;
  let width = 0;
  let height = 0;
  let seenIdat = false;
  let first = true;
  while (offset < full.length) {
    if (offset + 12 > full.length) throw invalid("PNG 数据块截断");
    const length = full.readUInt32BE(offset);
    const type = ascii(full, offset + 4, 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > full.length) throw invalid("PNG 数据块长度越界");
    const expectedCrc = full.readUInt32BE(dataEnd);
    if (crc32(full.subarray(offset + 4, dataEnd)) !== expectedCrc) {
      throw invalid(`PNG 数据块 ${type} CRC 校验失败`);
    }
    if (first && type !== "IHDR") throw invalid("PNG 首块不是 IHDR");
    if (type === "IHDR") {
      if (length !== 13) throw invalid("PNG IHDR 长度无效");
      width = full.readUInt32BE(dataStart);
      height = full.readUInt32BE(dataStart + 4);
    }
    if (type === "IDAT") seenIdat = true;
    first = false;
    offset = dataEnd + 4;
    if (type === "IEND") {
      if (offset !== full.length) throw invalid("PNG 在 IEND 之后存在尾随数据");
      if (!seenIdat) throw invalid("PNG 缺少 IDAT");
      return { contentType: "image/png", width, height };
    }
  }
  throw invalid("PNG 缺少 IEND");
}

/** JPEG：SOI + 标记段遍历取 SOF 尺寸 + EOI 恰为文件尾。熵编码数据不做像素解码。 */
function inspectJpeg(full: Buffer): DetectedFileType {
  if (!startsWith(full, [0xff, 0xd8])) throw invalid("JPEG 签名无效");
  if (full.length < 4 || full[full.length - 2] !== 0xff || full[full.length - 1] !== 0xd9) {
    throw invalid("JPEG 缺少结尾 EOI 或存在尾随数据");
  }
  let offset = 2;
  let width = 0;
  let height = 0;
  while (offset + 4 <= full.length) {
    if (full[offset] !== 0xff) throw invalid("JPEG 标记段损坏");
    let marker = full[offset + 1];
    // 跳过填充 0xFF。
    while (marker === 0xff && offset + 2 < full.length) {
      offset += 1;
      marker = full[offset + 1];
    }
    if (marker === 0xda) break; // SOS：之后为熵编码数据
    if (marker === 0xd9) break;
    if (marker >= 0xd0 && marker <= 0xd7) {
      offset += 2;
      continue;
    }
    const segmentLength = full.readUInt16BE(offset + 2);
    if (segmentLength < 2 || offset + 2 + segmentLength > full.length) {
      throw invalid("JPEG 标记段长度越界");
    }
    if ([0xc0, 0xc1, 0xc2].includes(marker)) {
      height = full.readUInt16BE(offset + 5);
      width = full.readUInt16BE(offset + 7);
    }
    offset += 2 + segmentLength;
  }
  if (!width || !height) throw invalid("JPEG 缺少帧尺寸（SOF）");
  return { contentType: "image/jpeg", width, height };
}

function inspectGif(head: Buffer, tail: Buffer): DetectedFileType {
  const header = ascii(head, 0, 6);
  if (header !== "GIF87a" && header !== "GIF89a") throw invalid("GIF 签名无效");
  if (head.length < 13) throw invalid("GIF 数据截断");
  if (tail.length === 0 || tail[tail.length - 1] !== 0x3b) {
    throw invalid("GIF 缺少结尾标记或存在尾随数据");
  }
  return {
    contentType: "image/gif",
    width: head.readUInt16LE(6),
    height: head.readUInt16LE(8),
  };
}

function inspectWebp(head: Buffer, sizeBytes: number): DetectedFileType {
  if (ascii(head, 0, 4) !== "RIFF" || ascii(head, 8, 4) !== "WEBP") {
    throw invalid("WebP 签名无效");
  }
  const riffSize = head.readUInt32LE(4);
  if (riffSize + 8 !== sizeBytes) throw invalid("WebP RIFF 长度与文件大小不一致");
  const chunk = ascii(head, 12, 4);
  let width = 0;
  let height = 0;
  if (chunk === "VP8X" && head.length >= 30) {
    width = 1 + (head[24] | (head[25] << 8) | (head[26] << 16));
    height = 1 + (head[27] | (head[28] << 8) | (head[29] << 16));
  } else if (chunk === "VP8L" && head.length >= 25) {
    const bits = head.readUInt32LE(21);
    width = 1 + (bits & 0x3fff);
    height = 1 + ((bits >> 14) & 0x3fff);
  } else if (chunk === "VP8 " && head.length >= 30) {
    width = head.readUInt16LE(26) & 0x3fff;
    height = head.readUInt16LE(28) & 0x3fff;
  } else {
    throw invalid("WebP 图像块无效");
  }
  return { contentType: "image/webp", width, height };
}

function inspectAvif(head: Buffer): DetectedFileType {
  if (ascii(head, 4, 4) !== "ftyp") throw invalid("AVIF 签名无效");
  const boxSize = head.readUInt32BE(0);
  if (boxSize < 16 || boxSize > head.length + 8) throw invalid("AVIF ftyp 盒长度无效");
  const brands = ascii(head, 8, Math.min(boxSize - 8, head.length - 8));
  if (!brands.includes("avif") && !brands.includes("avis")) {
    throw invalid("AVIF 品牌标记无效");
  }
  // 无解码库时不解析 ispe 尺寸，像素上限对 AVIF 不生效，见报告限制说明。
  return { contentType: "image/avif" };
}

function assertImageDimensions(detected: DetectedFileType): void {
  const { width, height } = detected;
  if (width === undefined || height === undefined) return;
  if (!width || !height) throw invalid("图片尺寸为零");
  if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) {
    throw new AppError(400, "IMAGE_DIMENSIONS_TOO_LARGE", "图片单边尺寸超过上限");
  }
  if (width * height > MAX_IMAGE_PIXELS) {
    throw new AppError(400, "IMAGE_DIMENSIONS_TOO_LARGE", "图片像素总数超过上限");
  }
}

/**
 * 按魔数识别真实类型。full 仅对图片提供（上限 10 MB，可整文件结构校验）；
 * 大文件只传 head/tail 各 64 KB。识别不出返回 null，由调用方按声明类型处置。
 */
export function detectFileType(input: {
  head: Buffer;
  tail: Buffer;
  sizeBytes: number;
  full?: Buffer;
}): DetectedFileType | null {
  const { head, tail, sizeBytes, full } = input;
  if (startsWith(head, [0x89, 0x50, 0x4e, 0x47])) {
    return full ? inspectPng(full) : { contentType: "image/png" };
  }
  if (startsWith(head, [0xff, 0xd8, 0xff])) {
    return full ? inspectJpeg(full) : { contentType: "image/jpeg" };
  }
  if (ascii(head, 0, 4) === "GIF8") return inspectGif(head, tail);
  if (ascii(head, 0, 4) === "RIFF" && ascii(head, 8, 4) === "WEBP") {
    return inspectWebp(head, sizeBytes);
  }
  if (ascii(head, 0, 4) === "RIFF" && ascii(head, 8, 4) === "WAVE") {
    return { contentType: "audio/wav" };
  }
  if (ascii(head, 4, 4) === "ftyp") {
    const brand = ascii(head, 8, 4);
    if (brand.startsWith("avif") || brand.startsWith("avis")) return inspectAvif(head);
    if (["isom", "iso2", "avc1", "mp41", "mp42", "M4V ", "dash", "iso5", "iso6"].includes(brand)) {
      return { contentType: "video/mp4" };
    }
    return null;
  }
  if (ascii(head, 0, 5) === "%PDF-") {
    if (!tail.includes(Buffer.from("%%EOF"))) throw invalid("PDF 缺少 %%EOF 结尾");
    return { contentType: "application/pdf" };
  }
  if (
    startsWith(head, [0x50, 0x4b, 0x03, 0x04]) ||
    startsWith(head, [0x50, 0x4b, 0x05, 0x06]) ||
    startsWith(head, [0x50, 0x4b, 0x07, 0x08])
  ) {
    return { contentType: "application/zip" };
  }
  if (startsWith(head, [0x1f, 0x8b])) return { contentType: "application/gzip" };
  if (head.length > 262 && ascii(head, 257, 5) === "ustar") {
    return { contentType: "application/x-tar" };
  }
  if (ascii(head, 0, 3) === "ID3" || startsWith(head, [0xff, 0xfb]) ||
      startsWith(head, [0xff, 0xf3]) || startsWith(head, [0xff, 0xf2])) {
    return { contentType: "audio/mpeg" };
  }
  if (ascii(head, 0, 4) === "OggS") return { contentType: "audio/ogg" };
  if (startsWith(head, [0x1a, 0x45, 0xdf, 0xa3])) return { contentType: "video/webm" };
  // 纯文本：头部无 NUL 且不是危险文本内容。
  if (head.length > 0 && !head.includes(0) && !dangerousContentReason(head)) {
    return { contentType: "text/plain" };
  }
  return null;
}

/**
 * 校验文件真实内容与声明一致，返回检测到的真实类型。
 * 伪装（声明 png 实为 html/zip/可执行等）在此被拒绝。
 */
export function validateFileContent(input: {
  kind: string;
  declaredContentType: string;
  filename?: string;
  head: Buffer;
  tail: Buffer;
  sizeBytes: number;
  full?: Buffer;
}): DetectedFileType {
  const declared = normalizeContentType(input.declaredContentType);
  const dangerous = dangerousContentReason(input.head);
  if (dangerous) {
    throw new AppError(400, "FILE_TYPE_FORBIDDEN", `不允许上传此类文件：${dangerous}`);
  }
  if (input.sizeBytes <= 0) throw invalid("文件为空");
  const detected = detectFileType(input);
  if (input.kind === "IMAGE" || imageContentTypes.has(declared)) {
    if (!detected || detected.contentType !== declared) {
      throw new AppError(
        400,
        "FILE_TYPE_MISMATCH",
        `文件真实类型与声明的 ${declared} 不一致，已拒绝伪装上传`,
      );
    }
    assertImageDimensions(detected);
  } else if (declared === "application/octet-stream") {
    // 未知类型仅允许私有（validateUpload 已拦截公开）；危险魔数已在上方拒绝。
    if (detected && imageContentTypes.has(detected.contentType)) {
      throw new AppError(400, "FILE_TYPE_MISMATCH", "图片文件必须按图片类型上传");
    }
    return detected ?? { contentType: "application/octet-stream" };
  } else if (declared === "application/epub+zip") {
    if (detected?.contentType !== "application/zip") {
      throw new AppError(400, "FILE_TYPE_MISMATCH", "EPUB 文件真实类型不是 ZIP 容器");
    }
    return { contentType: declared };
  } else if (declared === "audio/x-wav") {
    if (detected?.contentType !== "audio/wav") {
      throw new AppError(400, "FILE_TYPE_MISMATCH", "文件真实类型与声明不一致");
    }
    return detected;
  } else if (declared === "text/csv") {
    if (detected?.contentType !== "text/plain") {
      throw new AppError(400, "FILE_TYPE_MISMATCH", "CSV 文件真实类型不是纯文本");
    }
    return { contentType: declared };
  } else if (!detected || detected.contentType !== declared) {
    throw new AppError(
      400,
      "FILE_TYPE_MISMATCH",
      `文件真实类型与声明的 ${declared} 不一致，已拒绝伪装上传`,
    );
  }
  if (input.filename) assertFilenameMatchesType(input.filename, declared);
  return detected;
}

/* ------------------------------------------------------------------ */
/* 并发限制                                                            */
/* ------------------------------------------------------------------ */

export class UploadConcurrencyLimiter {
  private active = 0;
  constructor(private readonly max: number) {}
  tryAcquire(): boolean {
    if (this.active >= this.max) return false;
    this.active += 1;
    return true;
  }
  release(): void {
    this.active = Math.max(0, this.active - 1);
  }
  get activeCount(): number {
    return this.active;
  }
}

/* ------------------------------------------------------------------ */
/* 安全响应头                                                          */
/* ------------------------------------------------------------------ */

/**
 * 文件下载/预览响应头：禁止 MIME 嗅探、沙箱化文档上下文、
 * 非图片一律附件下载。S3 公开直链的响应头由存储/CDN 决定，
 * 无法在此控制，见报告中的部署要求。
 */
export function safeFileResponseHeaders(input: {
  contentType: string;
  originalName: string;
  visibility: string;
}): Record<string, string> {
  const contentType = normalizeContentType(input.contentType);
  const isPublicImage = input.visibility === "PUBLIC" && imageContentTypes.has(contentType);
  const filename = sanitizeFilename(input.originalName);
  return {
    "content-type": isPublicImage ? contentType : "application/octet-stream",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
    "cross-origin-resource-policy": isPublicImage ? "cross-origin" : "same-origin",
    "content-disposition": isPublicImage
      ? `inline; filename="${filename}"`
      : `attachment; filename="${filename}"`,
    "cache-control": isPublicImage ? "public, max-age=86400" : "private, no-store",
  };
}

/* ------------------------------------------------------------------ */
/* 存储后端                                                            */
/* ------------------------------------------------------------------ */

export function useLocalStorage(config: ApiConfig): boolean {
  return config.storageMock || !config.s3Bucket || !config.s3AccessKeyId || !config.s3SecretAccessKey;
}

function s3Client(config: ApiConfig): S3Client {
  if (!config.s3Bucket || !config.s3AccessKeyId || !config.s3SecretAccessKey) {
    throw new AppError(
      501,
      "STORAGE_NOT_CONFIGURED",
      "对象存储尚未配置：请设置 S3_BUCKET、S3_ACCESS_KEY_ID 和 S3_SECRET_ACCESS_KEY，或在开发环境启用 STORAGE_MOCK",
    );
  }
  return new S3Client({
    region: config.s3Region,
    endpoint: config.s3Endpoint,
    forcePathStyle: config.s3ForcePathStyle,
    credentials: {
      accessKeyId: config.s3AccessKeyId,
      secretAccessKey: config.s3SecretAccessKey,
    },
  });
}

export function localObjectPath(config: ApiConfig, objectKey: string): string {
  const root = path.resolve(config.localStorageDir);
  const target = path.resolve(root, objectKey);
  if (!target.startsWith(`${root}${path.sep}`)) {
    throw new AppError(400, "INVALID_OBJECT_KEY", "对象路径无效");
  }
  return target;
}

/** 本地存储令牌用途：上传与私有下载签名域分离，互不可冒用。 */
export type LocalStorageTokenPurpose = "upload" | "download";

export function signMockUpload(
  config: ApiConfig,
  assetId: string,
  purpose: LocalStorageTokenPurpose = "upload",
): string {
  const expires = Date.now() + 15 * 60 * 1000;
  const payload = `${assetId}.${expires}`;
  const signature = createHmac("sha256", config.storageSigningKey)
    .update(`llx-storage-${purpose}:${payload}`)
    .digest("base64url");
  return `${payload}.${signature}`;
}

export function verifyMockUpload(
  config: ApiConfig,
  assetId: string,
  token: string,
  purpose: LocalStorageTokenPurpose = "upload",
): boolean {
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const [tokenAssetId, expiresText, signature] = parts;
  if (tokenAssetId !== assetId || !expiresText || !signature) return false;
  if (!/^\d+$/.test(expiresText)) return false;
  const expires = Number(expiresText);
  const now = Date.now();
  // 已过期或有效期异常拉长（超过签发窗口容差）的令牌一律拒绝。
  if (expires < now || expires > now + 16 * 60 * 1000) return false;
  const expected = createHmac("sha256", config.storageSigningKey)
    .update(`llx-storage-${purpose}:${assetId}.${expiresText}`)
    .digest("base64url");
  const left = Buffer.from(signature);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

export async function createUploadUrl(
  config: ApiConfig,
  asset: { id: string; objectKey: string; contentType: string; sizeBytes: number },
): Promise<string> {
  if (useLocalStorage(config)) {
    // 本地直传返回同源相对地址：浏览器始终 PUT 到当前站点域名，
    // 不依赖 PUBLIC_API_URL 配置，避免跨源/混合内容导致 Failed to fetch。
    return `/v1/storage/mock-upload/${asset.id}?token=${encodeURIComponent(signMockUpload(config, asset.id))}`;
  }
  const client = s3Client(config);
  return getSignedUrl(
    client,
    new PutObjectCommand({
      Bucket: config.s3Bucket,
      Key: asset.objectKey,
      ContentType: normalizeContentType(asset.contentType),
      ContentLength: asset.sizeBytes,
    }),
    { expiresIn: 15 * 60 },
  );
}

export async function writeMockObject(
  config: ApiConfig,
  objectKey: string,
  body: Buffer,
): Promise<void> {
  const target = localObjectPath(config, objectKey);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, body);
}

export interface StreamedUploadResult {
  sizeBytes: number;
  sha256: string;
  head: Buffer;
  tail: Buffer;
  /** 仅当 collectFull 为真（图片，上限 10 MB）时提供整文件内容。 */
  full?: Buffer;
}

/**
 * 流式落盘：边收边写临时文件，只保留头/尾各 64 KB 嗅探缓冲与增量哈希，
 * 超过声明大小立即中止并删除临时文件。校验回调通过后才原子改名为正式对象，
 * 校验失败不留下任何文件。单请求内存占用与文件大小无关（图片整文件校验
 * 时额外保留至多 10 MB）。
 */
export async function writeMockObjectStream(
  config: ApiConfig,
  objectKey: string,
  source: AsyncIterable<Buffer | Uint8Array>,
  options: {
    expectedSizeBytes: number;
    maxBytes: number;
    collectFull?: boolean;
    validate?: (result: StreamedUploadResult) => void;
  },
): Promise<StreamedUploadResult> {
  const target = localObjectPath(config, objectKey);
  await mkdir(path.dirname(target), { recursive: true });
  const tempPath = `${target}.upload-${randomUUID()}.tmp`;
  const hash = createHash("sha256");
  let sizeBytes = 0;
  let head = Buffer.alloc(0);
  let tail = Buffer.alloc(0);
  const fullChunks: Buffer[] = [];
  const out = createWriteStream(tempPath, { flags: "wx" });
  try {
    for await (const chunk of source) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      sizeBytes += buf.length;
      if (sizeBytes > options.expectedSizeBytes || sizeBytes > options.maxBytes) {
        throw new AppError(413, "UPLOAD_TOO_LARGE", "上传文件超过声明大小或上限");
      }
      hash.update(buf);
      if (head.length < SNIFF_BYTES) {
        head = Buffer.concat([head, buf.subarray(0, SNIFF_BYTES - head.length)]);
      }
      tail = Buffer.concat([tail, buf]).subarray(-SNIFF_BYTES);
      if (options.collectFull) fullChunks.push(buf);
      if (!out.write(buf)) {
        await new Promise<void>((resolve, reject) => {
          out.once("drain", resolve);
          out.once("error", reject);
        });
      }
    }
    await new Promise<void>((resolve, reject) => {
      out.end(() => resolve());
      out.once("error", reject);
    });
    if (sizeBytes !== options.expectedSizeBytes) {
      throw new AppError(400, "UPLOAD_SIZE_MISMATCH", "上传文件大小与声明不一致");
    }
    const result: StreamedUploadResult = {
      sizeBytes,
      sha256: hash.digest("hex"),
      head,
      tail: Buffer.from(tail),
      full: options.collectFull ? Buffer.concat(fullChunks) : undefined,
    };
    options.validate?.(result);
    await rename(tempPath, target);
    return result;
  } catch (error) {
    out.destroy();
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function readS3Range(
  config: ApiConfig,
  objectKey: string,
  range: string,
  expectedLength: number,
  fromEnd: boolean,
): Promise<Buffer> {
  const client = s3Client(config);
  const result = await client.send(
    new GetObjectCommand({ Bucket: config.s3Bucket, Key: objectKey, Range: range }),
  );
  if (!result.Body) throw new AppError(400, "UPLOAD_NOT_FOUND", "上传文件不存在");
  const bytes = Buffer.from(await result.Body.transformToByteArray());
  // 个别 S3 兼容实现忽略 Range 返回整文件：按请求窗口裁剪，避免误判。
  if (bytes.length > expectedLength && !result.ContentRange) {
    return fromEnd ? bytes.subarray(bytes.length - expectedLength) : bytes.subarray(0, expectedLength);
  }
  return bytes;
}

export interface VerifiedStoredObject {
  sizeBytes: number;
  detectedContentType: string;
  sha256?: string;
}

/**
 * 完成上传前的服务端复核：大小 + 魔数/结构校验。
 * 图片整文件读回校验（上限 10 MB）；大文件只读头/尾各 64 KB，
 * 不把 200 MB 对象拉进内存。校验失败抛错，调用方应标记资产 REJECTED 并删除对象。
 */
export async function verifyStoredObject(
  config: ApiConfig,
  asset: {
    objectKey: string;
    sizeBytes: number;
    kind?: string;
    contentType?: string;
    originalName?: string;
  },
): Promise<VerifiedStoredObject> {
  const kind = asset.kind ?? (asset.contentType && imageContentTypes.has(normalizeContentType(asset.contentType)) ? "IMAGE" : "OTHER");
  const declared = asset.contentType ? normalizeContentType(asset.contentType) : "application/octet-stream";
  const isImage = kind === "IMAGE" || imageContentTypes.has(declared);

  if (useLocalStorage(config)) {
    const target = localObjectPath(config, asset.objectKey);
    const info = await stat(target).catch(() => null);
    if (!info) throw new AppError(400, "UPLOAD_NOT_FOUND", "上传文件不存在");
    if (info.size !== asset.sizeBytes) {
      throw new AppError(400, "UPLOAD_SIZE_MISMATCH", "上传文件大小与声明不一致");
    }
    const streamed = await writeMockObjectStreamDryRun(target, info.size, isImage);
    const detected = validateFileContent({
      kind,
      declaredContentType: declared,
      filename: asset.originalName,
      head: streamed.head,
      tail: streamed.tail,
      sizeBytes: info.size,
      full: streamed.full,
    });
    return { sizeBytes: info.size, detectedContentType: detected.contentType, sha256: streamed.sha256 };
  }

  const client = s3Client(config);
  const headResult = await client.send(
    new HeadObjectCommand({ Bucket: config.s3Bucket, Key: asset.objectKey }),
  );
  if (headResult.ContentLength !== asset.sizeBytes) {
    throw new AppError(400, "UPLOAD_SIZE_MISMATCH", "上传文件大小与声明不一致");
  }
  const size = asset.sizeBytes;
  let head: Buffer;
  let tail: Buffer;
  let full: Buffer | undefined;
  let sha256: string | undefined;
  if (isImage) {
    full = await readS3Range(config, asset.objectKey, `bytes=0-${size - 1}`, size, false);
    head = full.subarray(0, SNIFF_BYTES);
    tail = full.subarray(-SNIFF_BYTES);
    sha256 = createHash("sha256").update(full).digest("hex");
  } else {
    const headLength = Math.min(SNIFF_BYTES, size);
    const tailLength = Math.min(SNIFF_BYTES, size);
    head = await readS3Range(config, asset.objectKey, `bytes=0-${headLength - 1}`, headLength, false);
    tail = await readS3Range(config, asset.objectKey, `bytes=-${tailLength}`, tailLength, true);
  }
  const detected = validateFileContent({
    kind,
    declaredContentType: declared,
    filename: asset.originalName,
    head,
    tail,
    sizeBytes: size,
    full,
  });
  return { sizeBytes: size, detectedContentType: detected.contentType, sha256 };
}

/** 只读流式扫描本地对象（哈希 + 头/尾缓冲），不写文件。 */
async function writeMockObjectStreamDryRun(
  target: string,
  expectedSize: number,
  collectFull: boolean,
): Promise<StreamedUploadResult> {
  const hash = createHash("sha256");
  let sizeBytes = 0;
  let head = Buffer.alloc(0);
  let tail = Buffer.alloc(0);
  const fullChunks: Buffer[] = [];
  for await (const chunk of createReadStream(target)) {
    const buf = chunk as Buffer;
    sizeBytes += buf.length;
    hash.update(buf);
    if (head.length < SNIFF_BYTES) {
      head = Buffer.concat([head, buf.subarray(0, SNIFF_BYTES - head.length)]);
    }
    tail = Buffer.concat([tail, buf]).subarray(-SNIFF_BYTES);
    if (collectFull) fullChunks.push(buf);
  }
  if (sizeBytes !== expectedSize) {
    throw new AppError(400, "UPLOAD_SIZE_MISMATCH", "上传文件大小与声明不一致");
  }
  return {
    sizeBytes,
    sha256: hash.digest("hex"),
    head,
    tail: Buffer.from(tail),
    full: collectFull ? Buffer.concat(fullChunks) : undefined,
  };
}

export async function createDownloadUrl(
  config: ApiConfig,
  asset: { id: string; objectKey: string; originalName: string; contentType?: string; visibility?: string },
): Promise<string> {
  if (useLocalStorage(config)) {
    return `${config.publicApiUrl}/v1/storage/private/${asset.id}?token=${encodeURIComponent(signMockUpload(config, asset.id, "download"))}`;
  }
  const client = s3Client(config);
  const headers = safeFileResponseHeaders({
    contentType: asset.contentType ?? "application/octet-stream",
    originalName: asset.originalName,
    visibility: asset.visibility ?? "PRIVATE",
  });
  return getSignedUrl(
    client,
    new GetObjectCommand({
      Bucket: config.s3Bucket,
      Key: asset.objectKey,
      ResponseContentType: headers["content-type"],
      ResponseContentDisposition: headers["content-disposition"],
      ResponseCacheControl: headers["cache-control"],
    }),
    { expiresIn: 15 * 60 },
  );
}

export async function readMockObject(
  config: ApiConfig,
  objectKey: string,
): Promise<Buffer> {
  return readFile(localObjectPath(config, objectKey));
}

/** 流式读取本地对象，避免把大文件整份读入内存。 */
export function readMockObjectStream(config: ApiConfig, objectKey: string): Readable {
  return createReadStream(localObjectPath(config, objectKey));
}

export async function mockObjectSize(
  config: ApiConfig,
  objectKey: string,
): Promise<number | null> {
  const info = await stat(localObjectPath(config, objectKey)).catch(() => null);
  return info ? info.size : null;
}

export async function deleteStoredObject(
  config: ApiConfig,
  objectKey: string,
): Promise<void> {
  if (useLocalStorage(config)) {
    await rm(localObjectPath(config, objectKey), { force: true });
    return;
  }
  const client = s3Client(config);
  await client.send(new DeleteObjectCommand({ Bucket: config.s3Bucket, Key: objectKey }));
}

export function publicAvatarAssetUrl(
  config: ApiConfig,
  asset: { id: string; objectKey: string },
): string {
  if (config.s3PublicBaseUrl) return `${config.s3PublicBaseUrl}/${asset.objectKey}`;
  return `${config.publicApiUrl}/v1/storage/public-avatar/${asset.id}`;
}

export function publicAssetUrl(
  config: ApiConfig,
  asset: { id: string; objectKey: string; visibility: string },
): string | null {
  if (asset.visibility !== "PUBLIC") return null;
  if (config.s3PublicBaseUrl) return `${config.s3PublicBaseUrl}/${asset.objectKey}`;
  return `${config.publicApiUrl}/v1/storage/public/${asset.id}`;
}

/** 打开已存储对象的流（扫描用）；大文件不整份读入内存。 */
export async function openStoredObjectStream(
  config: ApiConfig,
  objectKey: string,
): Promise<AsyncIterable<Buffer | Uint8Array>> {
  if (useLocalStorage(config)) return readMockObjectStream(config, objectKey);
  const client = s3Client(config);
  const result = await client.send(
    new GetObjectCommand({ Bucket: config.s3Bucket, Key: objectKey }),
  );
  if (!result.Body) throw new AppError(400, "UPLOAD_NOT_FOUND", "上传文件不存在");
  return result.Body as AsyncIterable<Buffer | Uint8Array>;
}

/** 整份读回已存储对象（仅图片重编码，上限 MAX_IMAGE_BYTES）。 */
export async function readStoredObjectBytes(
  config: ApiConfig,
  objectKey: string,
  sizeBytes: number,
): Promise<Buffer> {
  if (sizeBytes > MAX_IMAGE_BYTES) {
    throw new AppError(400, "IMAGE_TOO_LARGE", "图片不能超过 10 MB");
  }
  if (useLocalStorage(config)) {
    const body = await readFile(localObjectPath(config, objectKey)).catch(() => null);
    if (!body) throw new AppError(400, "UPLOAD_NOT_FOUND", "上传文件不存在");
    if (body.length !== sizeBytes) {
      throw new AppError(400, "UPLOAD_SIZE_MISMATCH", "上传文件大小与声明不一致");
    }
    return body;
  }
  const body = await readS3Range(config, objectKey, `bytes=0-${sizeBytes - 1}`, sizeBytes, false);
  if (body.length !== sizeBytes) {
    throw new AppError(400, "UPLOAD_SIZE_MISMATCH", "上传文件大小与声明不一致");
  }
  return body;
}

/** 以重编码产物原子替换已存储对象（本地临时文件改名；S3 覆盖写）。 */
export async function replaceStoredObject(
  config: ApiConfig,
  objectKey: string,
  body: Buffer,
  contentType: string,
): Promise<void> {
  if (useLocalStorage(config)) {
    const target = localObjectPath(config, objectKey);
    await mkdir(path.dirname(target), { recursive: true });
    const tempPath = `${target}.reencode-${randomUUID()}.tmp`;
    try {
      await writeFile(tempPath, body, { flag: "wx" });
      await rename(tempPath, target);
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => undefined);
      throw error;
    }
    return;
  }
  const client = s3Client(config);
  await client.send(
    new PutObjectCommand({
      Bucket: config.s3Bucket,
      Key: objectKey,
      Body: body,
      ContentType: normalizeContentType(contentType),
      ContentLength: body.length,
    }),
  );
}
