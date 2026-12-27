import { testSecretFields } from "./helpers/test-config.js";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import type { ApiConfig } from "../src/config.js";
import {
  dangerousContentReason,
  detectFileType,
  MAX_FILE_BYTES,
  MAX_IMAGE_BYTES,
  safeFileResponseHeaders,
  signMockUpload,
  UploadConcurrencyLimiter,
  validateFileContent,
  validateUpload,
  verifyStoredObject,
  writeMockObject,
  writeMockObjectStream,
} from "../src/storage-service.js";
import { createFakePrisma } from "./helpers/fake-prisma.js";

/**
 * 上传安全测试：魔数/结构校验、伪装拒绝、安全响应头、流式落盘与并发限制。
 * 病毒扫描尚未接入，本文件不声称任何文件“无毒”。
 */

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=",
  "base64",
);
const GIF_1X1 = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let k = 0; k < 8; k += 1) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData));
  return Buffer.concat([length, typeAndData, crc]);
}

function makePng(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", Buffer.from([0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01])),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function makeJpeg(width = 1, height = 1): Buffer {
  const sof = Buffer.alloc(15);
  sof[0] = 8;
  sof.writeUInt16BE(height, 1);
  sof.writeUInt16BE(width, 3);
  sof[5] = 1;
  sof[6] = 1;
  sof[7] = 0x11;
  sof[8] = 0;
  const segment = (marker: number, data: Buffer) => {
    const length = Buffer.alloc(2);
    length.writeUInt16BE(data.length + 2);
    return Buffer.concat([Buffer.from([0xff, marker]), length, data]);
  };
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    segment(0xe0, Buffer.from("JFIF\0\x01\x01\0\0\x01\0\x01\0\0", "binary")),
    segment(0xc0, sof),
    segment(0xda, Buffer.from([1, 1, 0, 0, 63, 0])),
    Buffer.from([0x00, 0x3f, 0x00]),
    Buffer.from([0xff, 0xd9]),
  ]);
}

function makeWebp(width = 2, height = 3): Buffer {
  const vp8x = Buffer.alloc(10);
  vp8x.writeUIntLE(width - 1, 4, 3);
  vp8x.writeUIntLE(height - 1, 7, 3);
  const chunkSize = Buffer.alloc(4);
  chunkSize.writeUInt32LE(vp8x.length);
  const body = Buffer.concat([Buffer.from("WEBP"), Buffer.from("VP8X"), chunkSize, vp8x]);
  const riffSize = Buffer.alloc(4);
  riffSize.writeUInt32LE(body.length);
  return Buffer.concat([Buffer.from("RIFF"), riffSize, body]);
}

function makeAvif(): Buffer {
  const brands = Buffer.from("avifmif1avif", "ascii");
  const size = Buffer.alloc(4);
  size.writeUInt32BE(8 + brands.length);
  return Buffer.concat([size, Buffer.from("ftyp"), brands]);
}

function content(kind: string, declared: string, body: Buffer, filename?: string) {
  return validateFileContent({
    kind,
    declaredContentType: declared,
    filename,
    head: body.subarray(0, 64 * 1024),
    tail: body.subarray(-64 * 1024),
    sizeBytes: body.length,
    full: kind === "IMAGE" ? body : undefined,
  });
}

describe("上传声明校验", () => {
  it("拒绝网页/SVG/脚本/可执行类型与危险扩展名、双扩展名", () => {
    for (const contentType of ["text/html", "image/svg+xml", "application/javascript", "application/x-msdownload"]) {
      expect(() => validateUpload({ kind: "OTHER", contentType, sizeBytes: 10, filename: "a.bin" })).toThrow();
    }
    expect(() => validateUpload({ kind: "IMAGE", contentType: "image/png", sizeBytes: 10, filename: "a.exe" })).toThrow();
    expect(() => validateUpload({ kind: "IMAGE", contentType: "image/png", sizeBytes: 10, filename: "a.exe.png" })).toThrow();
    expect(() => validateUpload({ kind: "IMAGE", contentType: "image/png", sizeBytes: 10, filename: "a.png.exe" })).toThrow();
    expect(() => validateUpload({ kind: "IMAGE", contentType: "image/png", sizeBytes: 10, filename: "a.jpg" })).toThrow();
  });

  it("非图片禁止公开，大小上限生效", () => {
    expect(() => validateUpload({ kind: "DIGITAL_FILE", contentType: "application/pdf", sizeBytes: 10, filename: "a.pdf", visibility: "PUBLIC" })).toThrow();
    expect(() => validateUpload({ kind: "OTHER", contentType: "application/octet-stream", sizeBytes: 10, filename: "a.bin", visibility: "PUBLIC" })).toThrow();
    expect(() => validateUpload({ kind: "IMAGE", contentType: "image/png", sizeBytes: MAX_IMAGE_BYTES + 1, filename: "a.png" })).toThrow();
    expect(() => validateUpload({ kind: "DIGITAL_FILE", contentType: "application/zip", sizeBytes: MAX_FILE_BYTES + 1, filename: "a.zip" })).toThrow();
    expect(() => validateUpload({ kind: "DIGITAL_FILE", contentType: "application/zip", sizeBytes: MAX_FILE_BYTES, filename: "a.zip", visibility: "PRIVATE" })).not.toThrow();
  });
});

describe("魔数与结构校验", () => {
  it("真实图片通过并识别尺寸", () => {
    expect(content("IMAGE", "image/png", PNG_1X1, "a.png")).toMatchObject({ contentType: "image/png", width: 1, height: 1 });
    expect(content("IMAGE", "image/jpeg", makeJpeg(4, 5), "a.jpg")).toMatchObject({ width: 4, height: 5 });
    expect(content("IMAGE", "image/gif", GIF_1X1, "a.gif").contentType).toBe("image/gif");
    expect(content("IMAGE", "image/webp", makeWebp(2, 3), "a.webp")).toMatchObject({ width: 2, height: 3 });
    expect(content("IMAGE", "image/avif", makeAvif(), "a.avif").contentType).toBe("image/avif");
  });

  it("伪装图片被拒绝：HTML/SVG/ZIP/可执行冒充 PNG", () => {
    const disguises = [
      Buffer.from("<html><script>alert(1)</script></html>"),
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
      Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(30)]),
      Buffer.concat([Buffer.from([0x4d, 0x5a]), Buffer.alloc(60)]),
      Buffer.from("#!/bin/sh\nrm -rf /\n"),
      Buffer.from("plain text, not a png"),
    ];
    for (const body of disguises) {
      expect(() => content("IMAGE", "image/png", body, "a.png")).toThrow();
    }
  });

  it("结构损坏与尾随多语言载荷被拒绝", () => {
    const trailing = Buffer.concat([PNG_1X1, Buffer.from("<script>alert(1)</script>")]);
    expect(() => content("IMAGE", "image/png", trailing, "a.png")).toThrow(/尾随/);
    const corrupted = Buffer.from(PNG_1X1);
    corrupted[40] ^= 0xff;
    expect(() => content("IMAGE", "image/png", corrupted, "a.png")).toThrow();
    const jpegTrailing = Buffer.concat([makeJpeg(), Buffer.from("MZ payload")]);
    expect(() => content("IMAGE", "image/jpeg", jpegTrailing, "a.jpg")).toThrow();
    const webpBadSize = Buffer.from(makeWebp());
    webpBadSize.writeUInt32LE(9999, 4);
    expect(() => content("IMAGE", "image/webp", webpBadSize, "a.webp")).toThrow();
  });

  it("图片尺寸/像素上限拦截解压炸弹声明", () => {
    expect(() => content("IMAGE", "image/png", makePng(20_000, 20_000), "a.png")).toThrow();
    expect(() => content("IMAGE", "image/png", makePng(8_000, 8_000), "a.png")).toThrow();
    expect(content("IMAGE", "image/png", makePng(100, 100), "a.png").width).toBe(100);
  });

  it("数字文件真实类型必须与声明一致，危险魔数一律拒绝", () => {
    const pdf = Buffer.from("%PDF-1.7\nbody\n%%EOF");
    expect(content("DIGITAL_FILE", "application/pdf", pdf, "a.pdf").contentType).toBe("application/pdf");
    expect(() => content("DIGITAL_FILE", "application/zip", pdf, "a.zip")).toThrow();
    expect(() => content("DIGITAL_FILE", "text/plain", Buffer.from("<html>x</html>"), "a.txt")).toThrow();
    expect(content("DIGITAL_FILE", "text/csv", Buffer.from("a,b\n1,2\n"), "a.csv").contentType).toBe("text/csv");
    const elf = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(60)]);
    expect(dangerousContentReason(elf)).toContain("ELF");
    expect(() => content("OTHER", "application/octet-stream", elf, "a.bin")).toThrow();
    // WASM / OLE(MSI) / PHP 即使声明 octet-stream 也拒绝。
    const wasm = Buffer.concat([Buffer.from([0x00, 0x61, 0x73, 0x6d]), Buffer.alloc(16)]);
    expect(dangerousContentReason(wasm)).toContain("WebAssembly");
    expect(() => content("OTHER", "application/octet-stream", wasm, "a.bin")).toThrow();
    const ole = Buffer.concat([
      Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(64),
    ]);
    expect(dangerousContentReason(ole)).toContain("OLE");
    expect(() => content("OTHER", "application/octet-stream", ole, "a.bin")).toThrow();
    expect(() => content("OTHER", "text/plain", Buffer.from("<?php system($_GET['c']);"), "a.txt")).toThrow();
    // 未知二进制仅私有 octet-stream 可过（仍未经病毒扫描）。
    const unknown = Buffer.from([0x01, 0x02, 0x00, 0x03, 0x04]);
    expect(content("OTHER", "application/octet-stream", unknown, "a.bin").contentType).toBe("application/octet-stream");
    expect(detectFileType({ head: unknown, tail: unknown, sizeBytes: unknown.length })).toBeNull();
  });
});

describe("安全响应头与并发限制", () => {
  it("公开图片 inline + nosniff + CSP；私有文件附件 + no-store", () => {
    const publicHeaders = safeFileResponseHeaders({ contentType: "image/png", originalName: "a.png", visibility: "PUBLIC" });
    expect(publicHeaders).toMatchObject({
      "content-type": "image/png",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    });
    expect(publicHeaders["content-disposition"]).toContain("inline");
    const privateHeaders = safeFileResponseHeaders({ contentType: "application/pdf", originalName: "a.pdf", visibility: "PRIVATE" });
    expect(privateHeaders["content-type"]).toBe("application/octet-stream");
    expect(privateHeaders["content-disposition"]).toContain("attachment");
    expect(privateHeaders["cache-control"]).toContain("no-store");
    // 历史遗留的公开非图片资产降级为附件，不按声明类型内联。
    const legacy = safeFileResponseHeaders({ contentType: "text/html", originalName: "a.html", visibility: "PUBLIC" });
    expect(legacy["content-type"]).toBe("application/octet-stream");
    expect(legacy["content-disposition"]).toContain("attachment");
  });

  it("并发闸门达到上限后拒绝，释放后恢复", () => {
    const limiter = new UploadConcurrencyLimiter(2);
    expect(limiter.tryAcquire()).toBe(true);
    expect(limiter.tryAcquire()).toBe(true);
    expect(limiter.tryAcquire()).toBe(false);
    limiter.release();
    expect(limiter.tryAcquire()).toBe(true);
  });
});

describe("流式落盘与本地复核", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
  });

  async function tempConfig(): Promise<ApiConfig> {
    const dir = await mkdtemp(path.join(tmpdir(), "llx-upload-test-"));
    dirs.push(dir);
    return {
      ...testSecretFields(),
      storageMock: true,
      localStorageDir: dir,
      publicApiUrl: "http://localhost:4000",
    } as ApiConfig;
  }

  async function* chunks(body: Buffer, size = 7) {
    for (let offset = 0; offset < body.length; offset += size) {
      yield body.subarray(offset, offset + size);
    }
  }

  it("流式写入成功并给出哈希；超声明大小中止且不留临时文件", async () => {
    const config = await tempConfig();
    const result = await writeMockObjectStream(
      config,
      "tenants/t1/image/2026/12/a.png",
      chunks(PNG_1X1),
      { expectedSizeBytes: PNG_1X1.length, maxBytes: MAX_IMAGE_BYTES, collectFull: true },
    );
    expect(result.sizeBytes).toBe(PNG_1X1.length);
    expect(result.sha256).toHaveLength(64);

    await expect(
      writeMockObjectStream(config, "tenants/t1/image/2026/12/b.png", chunks(PNG_1X1), {
        expectedSizeBytes: 10,
        maxBytes: MAX_IMAGE_BYTES,
      }),
    ).rejects.toThrow();
    const files = await readdir(path.join(config.localStorageDir, "tenants/t1/image/2026/12"));
    expect(files).toEqual(["a.png"]);
  });

  it("校验回调拒绝伪装内容时不落盘", async () => {
    const config = await tempConfig();
    const html = Buffer.from("<html><script>alert(1)</script></html>");
    await expect(
      writeMockObjectStream(config, "tenants/t1/image/2026/12/fake.png", chunks(html), {
        expectedSizeBytes: html.length,
        maxBytes: MAX_IMAGE_BYTES,
        collectFull: true,
        validate: (streamed) =>
          validateFileContent({
            kind: "IMAGE",
            declaredContentType: "image/png",
            filename: "fake.png",
            head: streamed.head,
            tail: streamed.tail,
            sizeBytes: streamed.sizeBytes,
            full: streamed.full,
          }),
      }),
    ).rejects.toThrow();
    const files = await readdir(path.join(config.localStorageDir, "tenants/t1/image/2026/12"));
    expect(files).toEqual([]);
  });

  it("verifyStoredObject 本地复核拒绝伪装、通过真实图片", async () => {
    const config = await tempConfig();
    const html = Buffer.from("<html>x</html>");
    await writeMockObject(config, "tenants/t1/image/2026/12/fake.png", html);
    await expect(
      verifyStoredObject(config, {
        objectKey: "tenants/t1/image/2026/12/fake.png",
        sizeBytes: html.length,
        kind: "IMAGE",
        contentType: "image/png",
        originalName: "fake.png",
      }),
    ).rejects.toThrow();

    await writeMockObject(config, "tenants/t1/image/2026/12/real.png", PNG_1X1);
    await expect(
      verifyStoredObject(config, {
        objectKey: "tenants/t1/image/2026/12/real.png",
        sizeBytes: PNG_1X1.length,
        kind: "IMAGE",
        contentType: "image/png",
        originalName: "real.png",
      }),
    ).resolves.toMatchObject({ detectedContentType: "image/png" });
  });
});

describe("上传与下载路由", () => {
  const openApps: Array<Awaited<ReturnType<typeof buildApp>>> = [];
  const dirs: string[] = [];
  afterEach(async () => {
    while (openApps.length) await openApps.pop()?.close();
    while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
  });

  async function harness() {
    const dir = await mkdtemp(path.join(tmpdir(), "llx-upload-route-"));
    dirs.push(dir);
    const config: ApiConfig = {
      nodeEnv: "test",
      host: "127.0.0.1",
      port: 4000,
      databaseUrl: "postgresql://llx:password@localhost:5432/llx_store",
      ...testSecretFields(),
      corsOrigins: ["http://localhost:3000"],
      allowDevTenantHeader: true,
      exposeDevAuthTokens: true,
      sessionTtlDays: 30,
      cookieSecure: false,
      trustProxy: false,
      logLevel: "silent",
      emailMock: true,
      smtpPort: 587,
      smtpSecure: false,
      publicStorefrontUrl: "http://localhost:3300",
      requireAdminMfa: false,
      webauthnRpId: "localhost",
      webauthnRpName: "LLX Store",
      webauthnOrigin: "http://localhost:3300",
      storageMock: true,
      s3Region: "auto",
      s3ForcePathStyle: false,
      localStorageDir: dir,
      publicApiUrl: "http://localhost:4000",
      domainSystemSuffix: "example.com",
    };
    const fake = createFakePrisma();
    fake.seed("tenant", [
      { id: "tenant-1", slug: "shop-a", name: "店铺A", status: "ACTIVE", mode: "INDEPENDENT", defaultCurrency: "CNY", timezone: "Asia/Shanghai" },
    ]);
    const app = await buildApp({
      config,
      prisma: fake.prisma,
      checkDatabase: async () => undefined,
      checkRedisConnection: async () => undefined,
    });
    openApps.push(app);
    return { app, fake, config };
  }

  it("本地上传伪装图片被拒绝、资产标记 REJECTED 且无文件落盘", async () => {
    const { app, fake, config } = await harness();
    const html = Buffer.from("<html><script>alert(1)</script></html>");
    fake.seed("storageAsset", [
      {
        id: "asset-fake", tenantId: "tenant-1", kind: "IMAGE", visibility: "PUBLIC",
        status: "PENDING", objectKey: "tenants/tenant-1/image/2026/12/fake.png",
        originalName: "fake.png", contentType: "image/png", sizeBytes: html.length,
      },
    ]);
    const token = signMockUpload(config, "asset-fake");
    const response = await app.inject({
      method: "PUT",
      url: `/v1/storage/mock-upload/asset-fake?token=${encodeURIComponent(token)}`,
      headers: { "content-type": "image/png", "content-length": String(html.length) },
      payload: html,
    });
    expect(response.statusCode).toBe(400);
    expect(fake.tables.storageAsset[0].status).toBe("REJECTED");
    const files = await readdir(path.join(config.localStorageDir, "tenants/tenant-1/image/2026/12")).catch(() => []);
    expect(files).toEqual([]);
  });

  it("本地上传真实图片成功；公开下载带安全响应头", async () => {
    const { app, fake, config } = await harness();
    fake.seed("storageAsset", [
      {
        id: "asset-real", tenantId: "tenant-1", kind: "IMAGE", visibility: "PUBLIC",
        status: "PENDING", objectKey: "tenants/tenant-1/image/2026/12/real.png",
        originalName: "real.png", contentType: "image/png", sizeBytes: PNG_1X1.length,
      },
    ]);
    const token = signMockUpload(config, "asset-real");
    const upload = await app.inject({
      method: "PUT",
      url: `/v1/storage/mock-upload/asset-real?token=${encodeURIComponent(token)}`,
      headers: { "content-type": "image/png", "content-length": String(PNG_1X1.length) },
      payload: PNG_1X1,
    });
    expect(upload.statusCode).toBe(200);
    expect(upload.json().sha256).toHaveLength(64);

    fake.tables.storageAsset[0].status = "READY";
    const download = await app.inject({ method: "GET", url: "/v1/storage/public/asset-real" });
    expect(download.statusCode).toBe(200);
    expect(download.headers["x-content-type-options"]).toBe("nosniff");
    expect(download.headers["content-security-policy"]).toContain("sandbox");
    expect(download.headers["content-type"]).toContain("image/png");
    expect(download.rawPayload).toEqual(PNG_1X1);
  });

  it("PENDING_SCAN/REVOKED 资产禁止覆盖重传；上传令牌不能下载私有文件", async () => {
    const { app, fake, config } = await harness();
    for (const status of ["PENDING_SCAN", "REVOKED", "READY", "REJECTED"]) {
      fake.seed("storageAsset", [{
        id: `asset-${status}`, tenantId: "tenant-1", kind: "IMAGE", visibility: "PRIVATE",
        status, objectKey: `tenants/tenant-1/image/2026/12/${status}.png`,
        originalName: "a.png", contentType: "image/png", sizeBytes: PNG_1X1.length,
      }]);
      const token = signMockUpload(config, `asset-${status}`);
      const res = await app.inject({
        method: "PUT",
        url: `/v1/storage/mock-upload/asset-${status}?token=${encodeURIComponent(token)}`,
        headers: { "content-type": "image/png", "content-length": String(PNG_1X1.length) },
        payload: PNG_1X1,
      });
      expect(res.statusCode, status).toBe(409);
    }
    // READY 私有资产：上传用途令牌下载被拒，下载用途令牌才可（文件不存在时 404 而非 401）。
    const uploadToken = signMockUpload(config, "asset-READY", "upload");
    const denied = await app.inject({
      method: "GET",
      url: `/v1/storage/private/asset-READY?token=${encodeURIComponent(uploadToken)}`,
    });
    expect(denied.statusCode).toBe(401);
    const downloadToken = signMockUpload(config, "asset-READY", "download");
    const allowed = await app.inject({
      method: "GET",
      url: `/v1/storage/private/asset-READY?token=${encodeURIComponent(downloadToken)}`,
    });
    expect(allowed.statusCode).toBe(404);
    // 下载用途令牌也不能反向上传。
    const reverse = await app.inject({
      method: "PUT",
      url: `/v1/storage/mock-upload/asset-READY?token=${encodeURIComponent(downloadToken)}`,
      headers: { "content-type": "image/png", "content-length": String(PNG_1X1.length) },
      payload: PNG_1X1,
    });
    expect(reverse.statusCode).toBe(401);
  });
});
