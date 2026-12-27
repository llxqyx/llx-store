import { testSecretFields } from "./helpers/test-config.js";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import sharp from "sharp";
import { buildApp } from "../src/app.js";
import type { ApiConfig } from "../src/config.js";
import { writeMockObject } from "../src/storage-service.js";
import {
  assertUploadScanPassed,
  isUploadScanRequired,
  parseClamAvResponse,
  scanStreamWithClamAv,
} from "../src/upload-scan.js";
import { assertImagePixelLimit, reencodeImageBuffer } from "../src/upload-image.js";
import { createFakePrisma } from "./helpers/fake-prisma.js";

/**
 * 上传扫描 fail-closed 与图片重编码测试。
 * 扫描器为本地 INSTREAM 协议模拟（非真实 ClamAV），只验证客户端
 * 协议与失败关闭口径；真实 clamd + EICAR 验收见外部联调清单。
 */

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=",
  "base64",
);

function baseConfig(overrides: Partial<ApiConfig> = {}): ApiConfig {
  return {
    nodeEnv: "test",
    ...testSecretFields(),
    storageMock: true,
    localStorageDir: tmpdir(),
    publicApiUrl: "http://localhost:4000",
    ...overrides,
  } as ApiConfig;
}

async function* chunks(body: Buffer) {
  yield body;
}


/** 本地 INSTREAM 模拟：读完分块后按内容回 OK / FOUND / ERROR / 沉默。 */
async function fakeClamAv(servers: Server[], mode: "ok" | "found" | "error" | "silent"): Promise<number> {
  const server = createServer((socket) => {
    let buffer = Buffer.alloc(0);
    let received = Buffer.alloc(0);
    let headerConsumed = false;
    socket.on("data", (data: Buffer) => {
      buffer = Buffer.concat([buffer, data]);
      if (!headerConsumed) {
        const idx = buffer.indexOf(0);
        if (idx < 0) return;
        headerConsumed = true;
        buffer = buffer.subarray(idx + 1);
      }
      for (;;) {
        if (buffer.length < 4) return;
        const length = buffer.readUInt32BE(0);
        if (length === 0) {
          if (mode === "silent") return;
          const reply =
            mode === "found" || received.includes("FAKE-VIRUS-MARKER")
              ? "stream: Fake.Test.Signature FOUND\0"
              : mode === "error"
                ? "stream: INSTREAM size limit exceeded ERROR\0"
                : "stream: OK\0";
          socket.end(reply);
          return;
        }
        if (buffer.length < 4 + length) return;
        received = Buffer.concat([received, buffer.subarray(4, 4 + length)]);
        buffer = buffer.subarray(4 + length);
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return typeof address === "object" && address ? address.port : 0;
}

describe("病毒扫描 fail-closed", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    while (servers.length) await new Promise((resolve) => servers.pop()?.close(resolve));
  });

  it("生产默认必需扫描，非生产需显式启用", () => {
    expect(isUploadScanRequired(baseConfig({ nodeEnv: "production" }))).toBe(true);
    expect(isUploadScanRequired(baseConfig({ uploadScanRequired: true }))).toBe(true);
    expect(isUploadScanRequired(baseConfig())).toBe(false);
  });

  it("未启用扫描时明确返回未扫描，不冒充已扫描", async () => {
    await expect(
      assertUploadScanPassed(baseConfig(), async () => chunks(PNG_1X1)),
    ).resolves.toEqual({ scanned: false });
  });

  it("必需但未配置扫描器时 503 失败关闭", async () => {
    await expect(
      assertUploadScanPassed(baseConfig({ uploadScanRequired: true }), async () => chunks(PNG_1X1)),
    ).rejects.toMatchObject({ statusCode: 503, code: "UPLOAD_SCAN_NOT_CONFIGURED" });
  });

  it("扫描器不可达时 503 失败关闭", async () => {
    await expect(
      scanStreamWithClamAv(
        baseConfig({ clamavHost: "127.0.0.1", clamavPort: 1, clamavTimeoutMs: 2000 }),
        chunks(PNG_1X1),
      ),
    ).rejects.toMatchObject({ statusCode: 503, code: "UPLOAD_SCAN_UNAVAILABLE" });
  });

  it("扫描器明确 OK 才放行；FOUND 拒绝；ERROR 与超时失败关闭", async () => {
    const okPort = await fakeClamAv(servers, "ok");
    await expect(
      scanStreamWithClamAv(baseConfig({ clamavHost: "127.0.0.1", clamavPort: okPort }), chunks(PNG_1X1)),
    ).resolves.toBeUndefined();
    await expect(
      scanStreamWithClamAv(
        baseConfig({ clamavHost: "127.0.0.1", clamavPort: okPort }),
        chunks(Buffer.from("FAKE-VIRUS-MARKER")),
      ),
    ).rejects.toMatchObject({ statusCode: 400, code: "UPLOAD_INFECTED" });

    const errorPort = await fakeClamAv(servers, "error");
    await expect(
      scanStreamWithClamAv(baseConfig({ clamavHost: "127.0.0.1", clamavPort: errorPort }), chunks(PNG_1X1)),
    ).rejects.toMatchObject({ statusCode: 503 });

    const silentPort = await fakeClamAv(servers, "silent");
    await expect(
      scanStreamWithClamAv(
        baseConfig({ clamavHost: "127.0.0.1", clamavPort: silentPort, clamavTimeoutMs: 300 }),
        chunks(PNG_1X1),
      ),
    ).rejects.toMatchObject({ statusCode: 503, code: "UPLOAD_SCAN_UNAVAILABLE" });
  });

  it("无法识别的扫描响应一律失败关闭", () => {
    expect(() => parseClamAvResponse("stream: OK\0")).not.toThrow();
    expect(() => parseClamAvResponse("")).toThrow();
    expect(() => parseClamAvResponse("garbage")).toThrow();
    expect(() => parseClamAvResponse("stream: X FOUND")).toThrow(/安全扫描/);
  });
});

describe("图片重编码与像素限制", () => {
  it("像素闸门：单边与总像素（含动画帧）超限拒绝", () => {
    expect(() => assertImagePixelLimit(12_001, 1)).toThrow();
    expect(() => assertImagePixelLimit(8_000, 8_000)).toThrow();
    expect(() => assertImagePixelLimit(2_000, 2_000, 11)).toThrow();
    expect(() => assertImagePixelLimit(2_000, 2_000, 10)).not.toThrow();
    expect(() => assertImagePixelLimit(0, 10)).toThrow();
  });

  it("PNG 重编码剥离文本元数据且仍为合法 PNG", async () => {
    const withText = await sharp(PNG_1X1)
      .png()
      .withMetadata({ exif: { IFD0: { ImageDescription: "SECRET-LOCATION-TEXT" } } })
      .toBuffer()
      .catch(() => PNG_1X1);
    const result = await reencodeImageBuffer(withText, "image/png");
    expect(result.contentType).toBe("image/png");
    expect(result.body.includes("SECRET-LOCATION-TEXT")).toBe(false);
    const metadata = await sharp(result.body).metadata();
    expect(metadata.format).toBe("png");
    expect(metadata.exif).toBeUndefined();
  });

  it("JPEG 重编码剥离 EXIF", async () => {
    const jpeg = await sharp({
      create: { width: 4, height: 3, channels: 3, background: { r: 10, g: 20, b: 30 } },
    })
      .jpeg()
      .withMetadata({ exif: { IFD0: { ImageDescription: "SECRET-EXIF-TEXT" } } })
      .toBuffer();
    expect(jpeg.includes("SECRET-EXIF-TEXT")).toBe(true);
    const result = await reencodeImageBuffer(jpeg, "image/jpeg");
    expect(result.body.includes("SECRET-EXIF-TEXT")).toBe(false);
    expect((await sharp(result.body).metadata()).exif).toBeUndefined();
  });

  it("格式与声明不一致、损坏图片重编码拒绝", async () => {
    await expect(reencodeImageBuffer(PNG_1X1, "image/jpeg")).rejects.toMatchObject({
      code: "FILE_TYPE_MISMATCH",
    });
    await expect(
      reencodeImageBuffer(Buffer.from("not an image at all"), "image/png"),
    ).rejects.toThrow();
  });

  it("WebP/GIF/AVIF 可重编码为同格式", async () => {
    const create = { width: 3, height: 2, channels: 3 as const, background: { r: 1, g: 2, b: 3 } };
    const webp = await sharp({ create }).webp().toBuffer();
    expect((await reencodeImageBuffer(webp, "image/webp")).contentType).toBe("image/webp");
    const gif = await sharp({ create }).gif().toBuffer();
    expect((await reencodeImageBuffer(gif, "image/gif")).contentType).toBe("image/gif");
    const avif = await sharp({ create }).avif().toBuffer();
    expect((await reencodeImageBuffer(avif, "image/avif")).contentType).toBe("image/avif");
  });
});

describe("完成接口扫描闸门（路由级）", () => {
  const openApps: Array<Awaited<ReturnType<typeof buildApp>>> = [];
  const dirs: string[] = [];
  const servers: Server[] = [];
  afterEach(async () => {
    while (openApps.length) await openApps.pop()?.close();
    while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
    while (servers.length) await new Promise((resolve) => servers.pop()?.close(resolve));
  });

  async function harness(overrides: Partial<ApiConfig>) {
    const dir = await mkdtemp(path.join(tmpdir(), "llx-scan-route-"));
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
      ...overrides,
    };
    const fake = createFakePrisma();
    fake.seed("tenant", [
      { id: "tenant-1", slug: "shop-a", name: "店铺A", status: "ACTIVE", mode: "INDEPENDENT", defaultCurrency: "CNY", timezone: "Asia/Shanghai" },
    ]);
    fake.seed("user", [
      { id: "user-1", email: "owner@example.com", passwordHash: "x", displayName: "Owner", status: "ACTIVE" },
    ]);
    fake.seed("session", [
      {
        id: "session-1",
        userId: "user-1",
        tokenHash: createHash("sha256").update("test-token").digest("hex"),
        expiresAt: new Date(Date.now() + 86_400_000),
        revokedAt: null,
        lastSeenAt: new Date(),
      },
    ]);
    fake.seed("tenantMember", [
      { id: "member-1", tenantId: "tenant-1", userId: "user-1", role: "OWNER", status: "ACTIVE" },
    ]);
    const app = await buildApp({
      config,
      prisma: fake.prisma,
      checkDatabase: async () => undefined,
      checkRedisConnection: async () => undefined,
    });
    openApps.push(app);
    const complete = (assetId: string) =>
      app.inject({
        method: "POST",
        url: `/v1/admin/storage/assets/${assetId}/complete`,
        headers: { authorization: "Bearer test-token", "x-tenant-slug": "shop-a" },
      });
    return { app, config, fake, complete };
  }

  it("扫描未配置：图片重编码后 READY 并标记未扫描；非图片 503 隔离", async () => {
    const { config, fake, complete } = await harness({ uploadScanRequired: true });
    const objectKey = "tenants/tenant-1/image/2026/12/a.png";
    fake.seed("storageAsset", [
      {
        id: "asset-1", tenantId: "tenant-1", kind: "IMAGE", visibility: "PUBLIC",
        status: "PENDING", objectKey, originalName: "a.png",
        contentType: "image/png", sizeBytes: PNG_1X1.length,
      },
    ]);
    await writeMockObject(config, objectKey, PNG_1X1);

    const done = await complete("asset-1");
    expect(done.statusCode).toBe(200);
    const asset = fake.tables.storageAsset[0];
    expect(asset.status).toBe("READY");
    expect(asset.scanStatus).toBe("UNSCANNED_REENCODED");
    const stored = await readFile(path.join(config.localStorageDir, objectKey));
    expect(asset.sizeBytes).toBe(stored.length);
    expect(asset.sha256).toBe(createHash("sha256").update(stored).digest("hex"));
    expect((await sharp(stored).metadata()).format).toBe("png");

    const pdf = Buffer.from("%PDF-1.7\nhello\n%%EOF");
    const pdfKey = "tenants/tenant-1/digital_file/2026/12/b.pdf";
    fake.seed("storageAsset", [
      {
        id: "asset-pdf", tenantId: "tenant-1", kind: "DIGITAL_FILE", visibility: "PRIVATE",
        status: "PENDING", objectKey: pdfKey, originalName: "b.pdf",
        contentType: "application/pdf", sizeBytes: pdf.length,
      },
    ]);
    await writeMockObject(config, pdfKey, pdf);
    const blocked = await complete("asset-pdf");
    expect(blocked.statusCode).toBe(503);
    expect(fake.tables.storageAsset.find((row) => row.id === "asset-pdf")?.status).toBe("PENDING_SCAN");
  });

  it("扫描命中：400、资产 REJECTED 且对象删除", async () => {
    const port = await fakeClamAv(servers, "ok");
    const { config, fake, complete } = await harness({
      uploadScanRequired: true,
      clamavHost: "127.0.0.1",
      clamavPort: port,
    });
    const pdf = Buffer.from("%PDF-1.7\nFAKE-VIRUS-MARKER\n%%EOF");
    const objectKey = "tenants/tenant-1/digital_file/2026/12/a.pdf";
    fake.seed("storageAsset", [
      {
        id: "asset-2", tenantId: "tenant-1", kind: "DIGITAL_FILE", visibility: "PRIVATE",
        status: "PENDING", objectKey, originalName: "a.pdf",
        contentType: "application/pdf", sizeBytes: pdf.length,
      },
    ]);
    await writeMockObject(config, objectKey, pdf);
    const response = await complete("asset-2");
    expect(response.statusCode).toBe(400);
    expect(fake.tables.storageAsset[0].status).toBe("REJECTED");
    await expect(stat(path.join(config.localStorageDir, objectKey))).rejects.toThrow();
  });
});
