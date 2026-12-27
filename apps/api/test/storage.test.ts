import { testSecretFields } from "./helpers/test-config.js";
import { describe, expect, it } from "vitest";
import type { ApiConfig } from "../src/config.js";
import {
  buildObjectKey,
  sanitizeFilename,
  signMockUpload,
  validateUpload,
  verifyMockUpload,
} from "../src/storage-service.js";

const config = { ...testSecretFields() } as ApiConfig;

describe("对象存储", () => {
  it("生成租户隔离对象键并清理文件名", () => {
    const key = buildObjectKey({ tenantId: "tenant-1", kind: "IMAGE", filename: "商品图.png" });
    expect(key).toContain("tenants/tenant-1/image/");
    expect(key.endsWith(".png")).toBe(true);
    expect(sanitizeFilename("../secret?.txt")).not.toContain("/");
  });

  it("校验图片类型和大小", () => {
    expect(() => validateUpload({ kind: "IMAGE", contentType: "text/plain", sizeBytes: 10 })).toThrow();
    expect(() => validateUpload({ kind: "IMAGE", contentType: "image/png", sizeBytes: 11 * 1024 * 1024 })).toThrow();
    expect(() => validateUpload({ kind: "DIGITAL_FILE", contentType: "application/zip", sizeBytes: 1024 })).not.toThrow();
  });

  it("本地上传令牌可验证且绑定资产", () => {
    const token = signMockUpload(config, "asset-1");
    expect(verifyMockUpload(config, "asset-1", token)).toBe(true);
    expect(verifyMockUpload(config, "asset-2", token)).toBe(false);
  });

  it("本地令牌用途分离：上传令牌不能下载、私有下载令牌不能上传", () => {
    const upload = signMockUpload(config, "asset-1", "upload");
    const download = signMockUpload(config, "asset-1", "download");
    expect(verifyMockUpload(config, "asset-1", upload, "upload")).toBe(true);
    expect(verifyMockUpload(config, "asset-1", upload, "download")).toBe(false);
    expect(verifyMockUpload(config, "asset-1", download, "download")).toBe(true);
    expect(verifyMockUpload(config, "asset-1", download, "upload")).toBe(false);
    // 形状异常/过期文本/多余分段一律拒绝。
    expect(verifyMockUpload(config, "asset-1", `${upload}.extra`)).toBe(false);
    expect(verifyMockUpload(config, "asset-1", "asset-1.notanumber.sig")).toBe(false);
    expect(verifyMockUpload(config, "asset-1", "asset-1.1.sig")).toBe(false);
  });
});
