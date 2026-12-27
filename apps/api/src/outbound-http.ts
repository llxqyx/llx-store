import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";

/**
 * 出站 HTTP 安全客户端：所有由租户/插件配置决定目标地址的请求
 * （租户 Webhook 投递、OIDC 发现/令牌/JWKS）必须经此发出。
 *
 * SSRF 防护要点：
 * - 仅 https（策略显式允许时才放行 http，仅限非生产本地联调）；
 * - URL 不得含凭据或 fragment，主机名不得为 localhost/*.local/
 *   *.internal/云元数据主机名，单标签主机名一律拒绝；
 * - DNS 解析全部地址并逐一校验：任一地址为私有/保留/回环/链路本地/
 *   CGNAT/组播/文档保留段即整体拒绝（防混合解析绕过）；
 * - 连接钉住已校验的 IP（自定义 lookup），TLS SNI 与证书校验仍用
 *   原主机名，消除校验后重解析的 DNS rebinding 窗口；
 * - 不跟随重定向（3xx 原样返回，调用方按失败处理），不使用
 *   环境代理（agent:false，代理转发会绕过 IP 钉住）；
 * - 请求/响应体积与总超时均有上限。
 *
 * 策略由调用方按信任级别给出：租户可控目标 allowPrivate=false；
 * 运维在环境变量中配置的告警 Webhook 可 allowPrivate=true（运维
 * 自有内网接收端），但仍走超时/体积/不重定向约束。
 */
export interface OutboundPolicy {
  /** 允许 http 明文（仅非生产本地联调时由调用方开启）。 */
  allowHttp?: boolean;
  /** 允许私有/回环目标（仅运维配置的目标或非生产本地联调）。 */
  allowPrivate?: boolean;
  /** 端口白名单；未设置时不限制（仍受其余校验约束）。 */
  allowedPorts?: number[];
}

export interface OutboundRequest {
  method: "GET" | "POST";
  url: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

export interface OutboundResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export interface OutboundHttpClient {
  request(input: OutboundRequest, policy: OutboundPolicy): Promise<OutboundResponse>;
}

export class OutboundBlockedError extends Error {
  readonly code = "OUTBOUND_TARGET_BLOCKED";
  constructor(message: string) {
    super(message);
    this.name = "OutboundBlockedError";
  }
}

const MAX_REQUEST_BYTES = 1024 * 1024;
const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;

function ipv4ToInt(ip: string): number {
  return ip
    .split(".")
    .reduce((acc, part) => ((acc << 8) | Number(part)) >>> 0, 0);
}

function ipv4In(ip: number, base: string, prefixBits: number): boolean {
  const mask = prefixBits === 0 ? 0 : (0xffffffff << (32 - prefixBits)) >>> 0;
  return (ip & mask) === (ipv4ToInt(base) & mask);
}

const BLOCKED_IPV4_RANGES: Array<[string, number]> = [
  ["0.0.0.0", 8], // 本机/未指定
  ["10.0.0.0", 8], // 私有
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8], // 回环
  ["169.254.0.0", 16], // 链路本地（含云元数据 169.254.169.254）
  ["172.16.0.0", 12], // 私有
  ["192.0.0.0", 24], // IETF 特殊用途
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.88.99.0", 24], // 6to4 中继（已废弃）
  ["192.168.0.0", 16], // 私有
  ["198.18.0.0", 15], // 基准测试
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // 组播
  ["240.0.0.0", 4], // 保留（含广播）
];

/** 展开 IPv6 为 8 组 16 位整数；无法解析返回 null。 */
function expandIpv6(ip: string): number[] | null {
  let value = ip.toLowerCase();
  const zoneIndex = value.indexOf("%");
  if (zoneIndex >= 0) value = value.slice(0, zoneIndex);
  // IPv4 尾缀形式（如 ::ffff:192.0.2.1）先转成两组十六进制。
  const lastColon = value.lastIndexOf(":");
  const tail = lastColon >= 0 ? value.slice(lastColon + 1) : "";
  if (tail.includes(".")) {
    if (isIP(tail) !== 4) return null;
    const n = ipv4ToInt(tail);
    value = `${value.slice(0, lastColon + 1)}${((n >>> 16) & 0xffff).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = value.split("::");
  if (halves.length > 2) return null;
  const parseGroups = (text: string): number[] | null => {
    if (!text) return [];
    const groups = text.split(":").map((part) => Number.parseInt(part, 16));
    return groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff)
      ? groups
      : null;
  };
  const head = parseGroups(halves[0]);
  const rest = halves.length === 2 ? parseGroups(halves[1]) : [];
  if (!head || !rest) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const missing = 8 - head.length - rest.length;
  if (missing < 1) return null;
  return [...head, ...Array.from({ length: missing }, () => 0), ...rest];
}

/** 地址是否为私有/保留/回环等禁止出站目标。无法解析的地址按禁止处理。 */
export function isBlockedIp(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) {
    const n = ipv4ToInt(ip);
    return BLOCKED_IPV4_RANGES.some(([base, bits]) => ipv4In(n, base, bits));
  }
  if (version === 6) {
    const groups = expandIpv6(ip);
    if (!groups) return true;
    const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
    // :: 与 ::1
    if (groups.every((g) => g === 0)) return true;
    if (groups.slice(0, 7).every((g) => g === 0) && g7 === 1) return true;
    // IPv4 映射 ::ffff:a.b.c.d 与 NAT64 64:ff9b::/96：按内嵌 IPv4 判定
    const ipv4Mapped = groups.slice(0, 5).every((g) => g === 0) && g5 === 0xffff;
    const nat64 =
      g0 === 0x64 && g1 === 0xff9b && groups.slice(2, 6).every((g) => g === 0);
    if (ipv4Mapped || nat64) {
      const embedded = `${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`;
      return isBlockedIp(embedded);
    }
    if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 链路本地
    if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 唯一本地
    if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 组播
    if (g0 === 0x2001 && g1 === 0x0db8) return true; // 2001:db8::/32 文档保留
    if (g0 === 0x2002) return true; // 2002::/16 6to4（内嵌 IPv4 可指向内网）
    if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true; // 100::/64 丢弃
    void g2; void g3; void g4;
    return false;
  }
  return true;
}

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "metadata.google.internal",
  "metadata.google",
  "instance-data",
]);

/**
 * 同步校验出站 URL（不做 DNS）：协议、凭据、fragment、主机名形态、
 * IP 字面量、端口白名单。创建 Webhook/保存插件配置时先行调用，
 * 实际请求时再做 DNS 全量校验与 IP 钉住。
 */
export function assertOutboundUrlAllowed(
  rawUrl: string,
  policy: OutboundPolicy,
): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new OutboundBlockedError("目标地址不是合法 URL");
  }
  if (url.protocol !== "https:" && !(policy.allowHttp && url.protocol === "http:")) {
    throw new OutboundBlockedError("目标地址必须使用 https");
  }
  if (url.username || url.password) {
    throw new OutboundBlockedError("目标地址不得包含用户名或密码");
  }
  if (url.hash) {
    throw new OutboundBlockedError("目标地址不得包含 fragment");
  }
  const hostname = url.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
  if (!hostname) throw new OutboundBlockedError("目标地址缺少主机名");
  const port = url.port
    ? Number(url.port)
    : url.protocol === "https:"
      ? 443
      : 80;
  if (policy.allowedPorts && !policy.allowedPorts.includes(port)) {
    throw new OutboundBlockedError(`目标端口 ${port} 不在允许范围`);
  }
  if (!policy.allowPrivate) {
    if (
      BLOCKED_HOSTNAMES.has(hostname) ||
      hostname.endsWith(".localhost") ||
      hostname.endsWith(".local") ||
      hostname.endsWith(".internal") ||
      hostname.endsWith(".intranet") ||
      hostname.endsWith(".home") ||
      hostname.endsWith(".corp")
    ) {
      throw new OutboundBlockedError("目标主机名不允许");
    }
    if (isIP(hostname)) {
      if (isBlockedIp(hostname)) {
        throw new OutboundBlockedError("目标 IP 为私有或保留地址，不允许");
      }
    } else if (!hostname.includes(".")) {
      throw new OutboundBlockedError("目标主机名必须是完整域名");
    }
  }
  return url;
}

export type DnsLookupAll = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>;

const defaultLookupAll: DnsLookupAll = async (hostname) =>
  lookup(hostname, { all: true, verbatim: true });

/**
 * 解析主机名并校验全部地址，返回将要钉住连接的地址。
 * 任一解析结果为禁止地址即整体拒绝，避免轮询/混合解析绕过。
 */
export async function resolvePinnedAddress(
  hostname: string,
  policy: OutboundPolicy,
  lookupAll: DnsLookupAll = defaultLookupAll,
): Promise<{ address: string; family: number }> {
  const literal = isIP(hostname);
  if (literal) {
    if (!policy.allowPrivate && isBlockedIp(hostname)) {
      throw new OutboundBlockedError("目标 IP 为私有或保留地址，不允许");
    }
    return { address: hostname, family: literal };
  }
  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await lookupAll(hostname);
  } catch {
    throw new OutboundBlockedError("目标主机名解析失败");
  }
  if (addresses.length === 0) {
    throw new OutboundBlockedError("目标主机名解析失败");
  }
  if (!policy.allowPrivate) {
    for (const entry of addresses) {
      if (isBlockedIp(entry.address)) {
        throw new OutboundBlockedError("目标主机名解析到私有或保留地址，不允许");
      }
    }
  }
  return addresses[0];
}

export function createOutboundHttpClient(
  lookupAll: DnsLookupAll = defaultLookupAll,
): OutboundHttpClient {
  return {
    async request(input, policy) {
      const url = assertOutboundUrlAllowed(input.url, policy);
      const body = input.body ?? "";
      if (Buffer.byteLength(body, "utf8") > MAX_REQUEST_BYTES) {
        throw new OutboundBlockedError("出站请求体过大");
      }
      const hostname = url.hostname.replace(/^\[|\]$/g, "");
      const pinned = await resolvePinnedAddress(hostname, policy, lookupAll);
      const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const maxResponseBytes = input.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
      const isHttps = url.protocol === "https:";
      const port = url.port ? Number(url.port) : isHttps ? 443 : 80;

      return new Promise<OutboundResponse>((resolvePromise, rejectPromise) => {
        let settled = false;
        const resolve = (value: OutboundResponse) => {
          if (!settled) { settled = true; resolvePromise(value); }
        };
        const reject = (error: Error) => {
          if (!settled) { settled = true; rejectPromise(error); }
        };
        const req = (isHttps ? httpsRequest : httpRequest)(
          {
            protocol: url.protocol,
            hostname,
            port,
            path: `${url.pathname}${url.search}`,
            method: input.method,
            headers: {
              "user-agent": "LLX-Store-Outbound/1.0",
              accept: "application/json, text/plain;q=0.5",
              ...input.headers,
              ...(input.method === "POST"
                ? { "content-length": String(Buffer.byteLength(body, "utf8")) }
                : {}),
            },
            // 钉住已校验地址：连接层不再重新解析，杜绝 rebinding。
            lookup: (_host, options, callback) => {
              if ((options as { all?: boolean })?.all) {
                (callback as (
                  err: Error | null,
                  addresses: Array<{ address: string; family: number }>,
                ) => void)(null, [pinned]);
              } else {
                (callback as (
                  err: Error | null,
                  address: string,
                  family: number,
                ) => void)(null, pinned.address, pinned.family);
              }
            },
            ...(isHttps && !isIP(hostname) ? { servername: hostname } : {}),
            // agent:false 禁用全局 Agent 与 NODE_USE_ENV_PROXY 环境代理：
            // 经代理转发会绕过 IP 钉住（代理侧重新解析，rebinding 防护
            // 失效），且连接复用可能串到其它目标。每次新建连接。
            agent: false,
            timeout: timeoutMs,
          },
          (res) => {
            const chunks: Buffer[] = [];
            let received = 0;
            res.on("data", (chunk: Buffer) => {
              received += chunk.length;
              if (received > maxResponseBytes) {
                reject(new OutboundBlockedError("出站响应体过大"));
                req.destroy();
                return;
              }
              chunks.push(chunk);
            });
            res.on("end", () => {
              resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                body: Buffer.concat(chunks).toString("utf8"),
              });
            });
            res.on("error", reject);
          },
        );
        req.on("timeout", () => {
          req.destroy(new OutboundBlockedError("出站请求超时"));
        });
        req.on("error", (error) => {
          reject(
            error instanceof OutboundBlockedError
              ? error
              : new OutboundBlockedError("出站请求失败"),
          );
        });
        if (input.method === "POST" && body) req.write(body);
        req.end();
      });
    },
  };
}

export const defaultOutboundHttp: OutboundHttpClient = createOutboundHttpClient();
