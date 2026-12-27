#!/usr/bin/env node
// 对象存储 S3 兼容本地模拟测试：启动回环模拟 S3 服务器（真实校验
// SigV4 签名），用 AWS SDK 完成预签名上传、Head、预签名下载、删除，
// 并断言篡改签名被拒绝。
//
// 只证明客户端签名与 S3 协议交互正确，不证明真实 S3/MinIO 桶策略、
// 私有下载、生命周期或文件扫描已联调。真实联调需要 endpoint、桶与
// 密钥，见 docs/未完成事项清单.md 第 9 项。
//
// 用法（先 npm ci）：node scripts/s3-local-test.mjs
import assert from "node:assert/strict";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { createMockS3Server } from "./lib/mock-s3.mjs";

const ACCESS_KEY_ID = "MOCKACCESSKEYLOCAL01";
const SECRET_ACCESS_KEY = "mock-secret-for-local-test-only-0123456789";
const BUCKET = "llx-store-local-test";
const KEY = "tenants/tenant-local/image/2026/12/mock.png";
const BODY = Buffer.from("mock-image-bytes-for-local-s3-test");

const mock = await createMockS3Server({
  accessKeyId: ACCESS_KEY_ID,
  secretAccessKey: SECRET_ACCESS_KEY,
  region: "auto",
});
try {
  const client = new S3Client({
    region: "auto",
    endpoint: mock.endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId: ACCESS_KEY_ID, secretAccessKey: SECRET_ACCESS_KEY },
  });

  // 预签名上传（与 storage-service.createUploadUrl 相同路径）
  const uploadUrl = await getSignedUrl(
    client,
    new PutObjectCommand({
      Bucket: BUCKET,
      Key: KEY,
      ContentType: "image/png",
      ContentLength: BODY.length,
    }),
    { expiresIn: 900 },
  );
  const uploadResponse = await fetch(uploadUrl, {
    method: "PUT",
    headers: { "content-type": "image/png" },
    body: BODY,
  });
  assert.equal(uploadResponse.status, 200, "预签名上传应成功");

  // Head 校验大小（与 verifyStoredObject 相同路径）
  const head = await client.send(new HeadObjectCommand({ Bucket: BUCKET, Key: KEY }));
  assert.equal(head.ContentLength, BODY.length);

  // 预签名下载（与 createDownloadUrl 相同路径）
  const downloadUrl = await getSignedUrl(
    client,
    new GetObjectCommand({ Bucket: BUCKET, Key: KEY }),
    { expiresIn: 900 },
  );
  const downloadResponse = await fetch(downloadUrl);
  assert.equal(downloadResponse.status, 200, "预签名下载应成功");
  assert.deepEqual(Buffer.from(await downloadResponse.arrayBuffer()), BODY);

  // 篡改签名的预签名 URL 必须被拒绝，证明签名校验真实执行。
  const tampered = new URL(downloadUrl);
  const signature = tampered.searchParams.get("X-Amz-Signature");
  tampered.searchParams.set(
    "X-Amz-Signature",
    (signature.startsWith("0") ? "1" : "0") + signature.slice(1),
  );
  const tamperedResponse = await fetch(tampered);
  assert.equal(tamperedResponse.status, 403, "篡改签名应返回 403");

  // 删除后 Head 应 404
  await client.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: KEY }));
  await assert.rejects(
    client.send(new HeadObjectCommand({ Bucket: BUCKET, Key: KEY })),
    (error) => error?.$metadata?.httpStatusCode === 404,
  );

  assert.ok(mock.stats.verified >= 4, `签名验证通过次数应 >=4，实际 ${mock.stats.verified}`);
  assert.ok(mock.stats.rejected >= 1, "篡改签名应被计入拒绝");
  console.log(
    `S3 本地模拟测试通过：${mock.endpoint}，签名验证通过 ${mock.stats.verified} 次，拒绝 ${mock.stats.rejected} 次。`,
  );
  console.log("注意：这不证明真实对象存储联调；仍待真实 endpoint/桶/密钥与桶策略验证。");
} finally {
  await mock.close();
}
