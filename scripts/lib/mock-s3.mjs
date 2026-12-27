// 本地模拟 S3 兼容对象存储（仅隔离测试用，禁止对公网监听）。
//
// 不是“无条件成功”的假服务器：每个请求都按 AWS Signature Version 4
// 重新计算签名并比对，签名错误、过期预签名、未知 Access Key 一律
// 返回 403。支持 path-style 的 PUT/GET/HEAD/DELETE 对象操作与
// 预签名 URL（query string 鉴权），对象保存在内存中。
// 它只能证明客户端签名与协议交互正确，不证明真实 S3/MinIO
// 桶策略、私有下载、生命周期或文件扫描已联调。
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import http from "node:http";

function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}
function hmac(key, data) {
  return createHmac("sha256", key).update(data).digest();
}
function signingKey(secret, date, region) {
  const kDate = hmac(`AWS4${secret}`, date);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, "s3");
  return hmac(kService, "aws4_request");
}
function uriEncode(value, encodeSlash = true) {
  let out = encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  if (!encodeSlash) out = out.replace(/%2F/g, "/");
  return out;
}

/**
 * @param {{ accessKeyId: string, secretAccessKey: string, region?: string }} options
 * @returns {Promise<{ server: import("node:http").Server, port: number,
 *   endpoint: string, objects: Map<string, { body: Buffer, contentType: string }>,
 *   stats: { verified: number, rejected: number }, close: () => Promise<void> }>}
 */
export function createMockS3Server(options) {
  const region = options.region ?? "auto";
  const objects = new Map();
  const stats = { verified: 0, rejected: 0 };

  function verifySignature(req, url, body) {
    const authHeader = req.headers.authorization ?? "";
    const query = url.searchParams;
    let credential;
    let signedHeaders;
    let providedSignature;
    let amzDate;
    let payloadHash;
    let canonicalQuery;

    if (authHeader.startsWith("AWS4-HMAC-SHA256 ")) {
      const parts = Object.fromEntries(
        authHeader
          .slice("AWS4-HMAC-SHA256 ".length)
          .split(",")
          .map((part) => {
            const eq = part.indexOf("=");
            return [part.slice(0, eq).trim(), part.slice(eq + 1).trim()];
          }),
      );
      credential = parts.Credential;
      signedHeaders = parts.SignedHeaders;
      providedSignature = parts.Signature;
      amzDate = req.headers["x-amz-date"];
      payloadHash = req.headers["x-amz-content-sha256"] ?? sha256Hex(body);
      canonicalQuery = [...query.entries()]
        .map(([k, v]) => [uriEncode(k), uriEncode(v)])
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([k, v]) => `${k}=${v}`)
        .join("&");
    } else if (query.get("X-Amz-Algorithm") === "AWS4-HMAC-SHA256") {
      credential = query.get("X-Amz-Credential");
      signedHeaders = query.get("X-Amz-SignedHeaders");
      providedSignature = query.get("X-Amz-Signature");
      amzDate = query.get("X-Amz-Date");
      payloadHash = "UNSIGNED-PAYLOAD";
      const expires = Number(query.get("X-Amz-Expires") ?? "0");
      const signedAt = Date.parse(
        amzDate.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z"),
      );
      if (!Number.isFinite(signedAt) || Date.now() > signedAt + expires * 1000) {
        return { ok: false, code: "AccessDenied", message: "Request has expired" };
      }
      canonicalQuery = [...query.entries()]
        .filter(([k]) => k !== "X-Amz-Signature")
        .map(([k, v]) => [uriEncode(k), uriEncode(v)])
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([k, v]) => `${k}=${v}`)
        .join("&");
    } else {
      return { ok: false, code: "AccessDenied", message: "Missing AWS Signature Version 4" };
    }

    const [accessKeyId, date, credRegion, service, terminator] = (credential ?? "").split("/");
    if (
      accessKeyId !== options.accessKeyId ||
      credRegion !== region ||
      service !== "s3" ||
      terminator !== "aws4_request" ||
      !amzDate?.startsWith(date)
    ) {
      return { ok: false, code: "InvalidAccessKeyId", message: "Credential scope mismatch" };
    }

    const headerNames = signedHeaders.split(";").map((h) => h.trim().toLowerCase());
    const canonicalHeaders = headerNames
      .map((name) => `${name}:${String(req.headers[name] ?? "").trim().replace(/\s+/g, " ")}\n`)
      .join("");
    const canonicalUri = url.pathname
      .split("/")
      .map((segment) => uriEncode(decodeURIComponent(segment)))
      .join("/");
    const canonicalRequest = [
      req.method,
      canonicalUri,
      canonicalQuery,
      canonicalHeaders,
      headerNames.join(";"),
      payloadHash,
    ].join("\n");
    const scope = `${date}/${region}/s3/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      scope,
      sha256Hex(canonicalRequest),
    ].join("\n");
    const expected = createHmac("sha256", signingKey(options.secretAccessKey, date, region))
      .update(stringToSign)
      .digest("hex");
    const left = Buffer.from(providedSignature ?? "");
    const right = Buffer.from(expected);
    if (left.length !== right.length || !timingSafeEqual(left, right)) {
      return { ok: false, code: "SignatureDoesNotMatch", message: "Signature verification failed" };
    }
    return { ok: true };
  }

  function sendXml(res, status, code, message) {
    const body = `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${message}</Message></Error>`;
    res.writeHead(status, { "content-type": "application/xml" });
    res.end(body);
  }

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url, "http://127.0.0.1");
      const verdict = verifySignature(req, url, body);
      if (!verdict.ok) {
        stats.rejected += 1;
        sendXml(res, 403, verdict.code, verdict.message);
        return;
      }
      stats.verified += 1;

      // path-style: /<bucket>/<key...>
      const segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      const [bucket, ...keyParts] = segments;
      const key = keyParts.join("/");
      // ListObjectsV2：GET /<bucket>?list-type=2&prefix=...（异地备份保留清理模拟用）
      if (bucket && !key && req.method === "GET" && url.searchParams.get("list-type") === "2") {
        const prefix = url.searchParams.get("prefix") ?? "";
        const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
        const contents = [...objects.entries()]
          .filter(([mapKey]) => mapKey.startsWith(`${bucket}/${prefix}`))
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([mapKey, object]) => {
            const objectKey = mapKey.slice(bucket.length + 1);
            return `<Contents><Key>${esc(objectKey)}</Key><Size>${object.body.length}</Size>` +
              `<ETag>"${createHash("md5").update(object.body).digest("hex")}"</ETag>` +
              `<StorageClass>STANDARD</StorageClass></Contents>`;
          }).join("");
        res.writeHead(200, { "content-type": "application/xml" });
        res.end(`<?xml version="1.0" encoding="UTF-8"?>` +
          `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
          `<Name>${esc(bucket)}</Name><Prefix>${esc(prefix)}</Prefix>` +
          `<KeyCount>${contents ? contents.split("<Contents>").length - 1 : 0}</KeyCount>` +
          `<MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`);
        return;
      }
      if (!bucket || !key) {
        sendXml(res, 400, "InvalidRequest", "Bucket and key are required (path-style)");
        return;
      }
      const mapKey = `${bucket}/${key}`;

      if (req.method === "PUT") {
        objects.set(mapKey, {
          body,
          contentType: req.headers["content-type"] ?? "application/octet-stream",
        });
        res.writeHead(200, { etag: `"${createHash("md5").update(body).digest("hex")}"` });
        res.end();
      } else if (req.method === "GET" || req.method === "HEAD") {
        const object = objects.get(mapKey);
        if (!object) {
          sendXml(res, 404, "NoSuchKey", "The specified key does not exist");
          return;
        }
        // 支持 Range 读取：完成上传校验只需读回头/尾，不必整文件下载。
        let body = object.body;
        let status = 200;
        const rangeHeaders = {};
        const range = req.method === "GET" ? req.headers.range : undefined;
        const match = typeof range === "string" ? /^bytes=(\d*)-(\d*)$/.exec(range) : null;
        if (match && (match[1] !== "" || match[2] !== "")) {
          const total = object.body.length;
          let start;
          let end;
          if (match[1] === "") {
            const suffix = Number(match[2]);
            start = Math.max(0, total - suffix);
            end = total - 1;
          } else {
            start = Number(match[1]);
            end = match[2] === "" ? total - 1 : Math.min(Number(match[2]), total - 1);
          }
          if (start > end || start >= total) {
            res.writeHead(416, { "content-range": `bytes */${total}` });
            res.end();
            return;
          }
          body = object.body.subarray(start, end + 1);
          status = 206;
          rangeHeaders["content-range"] = `bytes ${start}-${end}/${total}`;
          rangeHeaders["accept-ranges"] = "bytes";
        }
        res.writeHead(status, {
          "content-type": object.contentType,
          "content-length": body.length,
          etag: `"${createHash("md5").update(object.body).digest("hex")}"`,
          ...rangeHeaders,
        });
        res.end(req.method === "HEAD" ? undefined : body);
      } else if (req.method === "DELETE") {
        objects.delete(mapKey);
        res.writeHead(204);
        res.end();
      } else {
        sendXml(res, 405, "MethodNotAllowed", `Unsupported method ${req.method}`);
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        server,
        port: address.port,
        endpoint: `http://127.0.0.1:${address.port}`,
        objects,
        stats,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}
