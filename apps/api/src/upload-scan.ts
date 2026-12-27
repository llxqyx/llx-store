import { connect, type Socket } from "node:net";
import type { ApiConfig } from "./config.js";
import { AppError } from "./errors.js";

/**
 * 上传病毒扫描（ClamAV clamd INSTREAM 接口，fail-closed）。
 *
 * 判定口径：
 * - 生产环境默认必需扫描；非生产由 UPLOAD_SCAN_REQUIRED=true 启用。
 * - 必需但未配置 CLAMAV_HOST、连接失败、超时、响应无法识别、
 *   扫描器报错，一律抛 503 且资产不得进入 READY（失败关闭，
 *   不存在“扫描器挂了就放行”的路径）。
 * - 命中病毒抛 400 UPLOAD_INFECTED，调用方应标记 REJECTED 并删除对象。
 * - 只有扫描器明确返回 OK 才放行。
 *
 * 协议为 clamd 公开的 INSTREAM：发送 "zINSTREAM\0"，随后每块以
 * 4 字节大端长度为前缀，最后以 0 长度块结束；响应形如
 * "stream: OK" / "stream: <签名> FOUND" / "... ERROR"。
 * 本模块只实现客户端接口；真实 clamd 部署、签名库更新与 EICAR
 * 验收属于外部联调，未联调前不得宣称已杀毒（见报告清单）。
 */

const CHUNK_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 4096;
export const DEFAULT_CLAMAV_PORT = 3310;
export const DEFAULT_CLAMAV_TIMEOUT_MS = 30_000;

export function isUploadScanRequired(config: ApiConfig): boolean {
  return config.uploadScanRequired === true || config.nodeEnv === "production";
}

export interface UploadScanResult {
  /** true 表示扫描器已明确返回 OK；false 表示本环境未要求扫描（未扫描）。 */
  scanned: boolean;
}

function scanUnavailable(message: string): AppError {
  return new AppError(503, "UPLOAD_SCAN_UNAVAILABLE", message);
}

/** 解析 clamd INSTREAM 响应；无法识别一律失败关闭。 */
export function parseClamAvResponse(response: string): void {
  const text = response.replace(/\0/g, "").trim();
  if (/(^|:\s*)OK$/.test(text) && !text.includes("FOUND") && !text.includes("ERROR")) {
    return;
  }
  if (text.includes("FOUND")) {
    // 不把签名名回显给上传方，避免给绕过扫描提供反馈。
    throw new AppError(400, "UPLOAD_INFECTED", "文件未通过安全扫描，已拒绝");
  }
  throw scanUnavailable("文件安全扫描未返回明确结果，上传暂未完成，请稍后重试");
}

async function writeAll(socket: Socket, data: Buffer): Promise<void> {
  if (socket.write(data)) return;
  await new Promise<void>((resolve, reject) => {
    const onDrain = () => {
      socket.off("error", onError);
      resolve();
    };
    const onError = (error: Error) => {
      socket.off("drain", onDrain);
      reject(error);
    };
    socket.once("drain", onDrain);
    socket.once("error", onError);
  });
}

/**
 * 把文件流送入 clamd INSTREAM 扫描。流式发送，内存占用与文件大小无关
 * （每块重切为 64 KB）。任一环节失败都抛错，不放行。
 */
export async function scanStreamWithClamAv(
  config: ApiConfig,
  source: AsyncIterable<Buffer | Uint8Array>,
): Promise<void> {
  const host = config.clamavHost?.trim();
  if (!host) {
    throw new AppError(
      503,
      "UPLOAD_SCAN_NOT_CONFIGURED",
      "文件安全扫描尚未配置，上传暂不能完成；请配置 CLAMAV_HOST 后重试",
    );
  }
  const port = config.clamavPort ?? DEFAULT_CLAMAV_PORT;
  const timeoutMs = config.clamavTimeoutMs ?? DEFAULT_CLAMAV_TIMEOUT_MS;

  const socket = connect({ host, port });
  let response = Buffer.alloc(0);
  let socketError: Error | null = null;
  socket.on("data", (chunk: Buffer) => {
    if (response.length < MAX_RESPONSE_BYTES) {
      response = Buffer.concat([response, chunk]).subarray(0, MAX_RESPONSE_BYTES);
    }
  });
  socket.on("error", (error) => {
    socketError = error;
  });

  const deadline = new Promise<never>((_resolve, reject) => {
    const timer = setTimeout(() => {
      socket.destroy();
      reject(scanUnavailable("文件安全扫描超时，上传暂未完成，请稍后重试"));
    }, timeoutMs);
    timer.unref?.();
    socket.once("close", () => clearTimeout(timer));
  });

  const run = (async () => {
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    await writeAll(socket, Buffer.from("zINSTREAM\0", "ascii"));
    for await (const chunk of source) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      for (let offset = 0; offset < buf.length; offset += CHUNK_BYTES) {
        const piece = buf.subarray(offset, offset + CHUNK_BYTES);
        const header = Buffer.alloc(4);
        header.writeUInt32BE(piece.length, 0);
        await writeAll(socket, header);
        await writeAll(socket, piece);
      }
      if (socketError) throw socketError;
    }
    const terminator = Buffer.alloc(4);
    await writeAll(socket, terminator);
    await new Promise<void>((resolve, reject) => {
      socket.once("close", resolve);
      socket.once("error", reject);
      socket.end();
    });
    if (socketError && response.length === 0) throw socketError;
    parseClamAvResponse(response.toString("utf8"));
  })();

  try {
    await Promise.race([run, deadline]);
  } catch (error) {
    socket.destroy();
    if (error instanceof AppError) throw error;
    throw scanUnavailable("文件安全扫描服务不可用，上传暂未完成，请稍后重试");
  }
}

/**
 * 完成上传前的扫描闸门。sourceFactory 每次调用返回新的文件流，
 * 仅在确实需要扫描时才打开，避免无谓读取对象。
 */
export async function assertUploadScanPassed(
  config: ApiConfig,
  sourceFactory: () => Promise<AsyncIterable<Buffer | Uint8Array>>,
): Promise<UploadScanResult> {
  if (!isUploadScanRequired(config)) return { scanned: false };
  const source = await sourceFactory();
  await scanStreamWithClamAv(config, source);
  return { scanned: true };
}
