import { testSecretFields } from "./helpers/test-config.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ApiConfig } from "../src/config.js";
import {
  createDownloadUrl,
  createUploadUrl,
  deleteStoredObject,
  verifyStoredObject,
} from "../src/storage-service.js";
// 模拟服务器是 scripts/lib 下的纯 JS，测试与运维脚本共用同一实现；
// 它真实校验 SigV4 签名，不是无条件成功的假服务器。
// @ts-ignore - .mjs 无类型声明，运行时由 vitest 直接加载
import { createMockS3Server } from "../../../scripts/lib/mock-s3.mjs";

describe("对象存储 S3 兼容本地模拟", () => {
  const ACCESS_KEY_ID = "MOCKACCESSKEYLOCAL01";
  const SECRET_ACCESS_KEY = "mock-secret-for-local-test-only-0123456789";
  const BODY = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=",
    "base64",
  );
  let mock: Awaited<ReturnType<typeof createMockS3Server>>;
  let config: ApiConfig;
  const asset = {
    id: "asset-local-1",
    objectKey: "tenants/tenant-local/image/2026/12/mock.png",
    contentType: "image/png",
    sizeBytes: BODY.length,
    originalName: "mock.png",
  };

  beforeAll(async () => {
    mock = await createMockS3Server({
      accessKeyId: ACCESS_KEY_ID,
      secretAccessKey: SECRET_ACCESS_KEY,
      region: "auto",
    });
    config = {
      ...testSecretFields(),
      storageMock: false,
      s3Endpoint: mock.endpoint,
      s3Region: "auto",
      s3Bucket: "llx-store-local-test",
      s3AccessKeyId: ACCESS_KEY_ID,
      s3SecretAccessKey: SECRET_ACCESS_KEY,
      s3ForcePathStyle: true,
      publicApiUrl: "http://127.0.0.1:4000",
      localStorageDir: "./storage",
    } as ApiConfig;
  });
  afterAll(async () => {
    await mock.close();
  });

  it("预签名上传、Head 校验、预签名下载、删除全流程", async () => {
    const uploadUrl = await createUploadUrl(config, asset);
    const upload = await fetch(uploadUrl, {
      method: "PUT",
      headers: { "content-type": "image/png" },
      body: BODY,
    });
    expect(upload.status).toBe(200);

    await expect(verifyStoredObject(config, asset)).resolves.toMatchObject({
      sizeBytes: BODY.length,
      detectedContentType: "image/png",
    });

    const downloadUrl = await createDownloadUrl(config, asset);
    const download = await fetch(downloadUrl);
    expect(download.status).toBe(200);
    expect(Buffer.from(await download.arrayBuffer())).toEqual(BODY);

    await deleteStoredObject(config, asset.objectKey);
    await expect(verifyStoredObject(config, asset)).rejects.toThrow();
    expect(mock.objects.size).toBe(0);
    expect(mock.stats.verified).toBeGreaterThanOrEqual(4);
  });

  it("篡改预签名签名被拒绝（403）", async () => {
    const url = new URL(await createDownloadUrl(config, asset));
    const signature = url.searchParams.get("X-Amz-Signature") ?? "";
    url.searchParams.set(
      "X-Amz-Signature",
      (signature.startsWith("0") ? "1" : "0") + signature.slice(1),
    );
    const response = await fetch(url);
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("SignatureDoesNotMatch");
    expect(mock.stats.rejected).toBeGreaterThanOrEqual(1);
  });

  it("错误 Secret 的 SDK 请求被拒绝", async () => {
    const badConfig = { ...config, s3SecretAccessKey: "wrong-secret-value" } as ApiConfig;
    await expect(verifyStoredObject(badConfig, asset)).rejects.toThrow();
  });

  it("S3 直传伪装文件在完成校验时被魔数拒绝", async () => {
    const disguised = {
      id: "asset-local-2",
      objectKey: "tenants/tenant-local/image/2026/12/fake.png",
      contentType: "image/png",
      sizeBytes: 0,
      originalName: "fake.png",
      kind: "IMAGE",
    };
    const html = Buffer.from("<html><script>alert(1)</script></html>");
    disguised.sizeBytes = html.length;
    const uploadUrl = await createUploadUrl(config, disguised);
    const upload = await fetch(uploadUrl, {
      method: "PUT",
      headers: { "content-type": "image/png" },
      body: html,
    });
    expect(upload.status).toBe(200);
    await expect(verifyStoredObject(config, disguised)).rejects.toThrow();
    await deleteStoredObject(config, disguised.objectKey);
  });
});
