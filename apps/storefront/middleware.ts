import { NextResponse, type NextRequest } from "next/server";

// 已删除/未绑定/已停用的商家与分站域名直接返回 404，不再以 200 显示提示页，
// 避免搜索引擎与分享抓取把死域名当正常店铺。host-context 查询失败时放行，
// 不因 API 短暂故障误伤正常店铺。
//
// 结果按域名缓存 60 秒：中间件对每个页面请求都会查询，若不缓存，全部
// 前台流量会共用 API 的同源限流桶并触发 429，导致未绑定域名被放行。
const CACHE_TTL_MS = 60_000;
const hostKindCache = new Map<string, { kind: string; expiresAt: number }>();

async function hostKind(host: string): Promise<string | null> {
  const cached = hostKindCache.get(host);
  if (cached && cached.expiresAt > Date.now()) return cached.kind;
  try {
    const apiBase = (process.env.INTERNAL_API_URL ?? "http://127.0.0.1:4000").replace(/\/$/, "");
    const res = await fetch(`${apiBase}/v1/host-context`, {
      headers: { "x-forwarded-host": host },
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return cached?.kind ?? null;
    const data = (await res.json()) as { kind?: string };
    const kind = typeof data.kind === "string" ? data.kind : null;
    if (kind) {
      if (hostKindCache.size > 500) hostKindCache.clear();
      hostKindCache.set(host, { kind, expiresAt: Date.now() + CACHE_TTL_MS });
    }
    return kind;
  } catch {
    return cached?.kind ?? null;
  }
}

export async function middleware(req: NextRequest) {
  const host = req.headers.get("host")?.split(":")[0]?.toLowerCase();
  if (!host) return NextResponse.next();
  const kind = await hostKind(host);
  if (kind === "unbound" || kind === "frozen") {
    return new NextResponse(
      "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><title>404 - 店铺不存在</title><meta name=\"robots\" content=\"noindex,nofollow\"></head><body style=\"font-family:sans-serif;text-align:center;padding:80px 20px\"><h1>404</h1><p>该域名尚未绑定店铺，或店铺已删除/停用。</p><p>请确认域名是否正确，或联系平台管理员开通。</p></body></html>",
      { status: 404, headers: { "content-type": "text/html; charset=utf-8" } },
    );
  }
  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|icon-192.png|.*\\.(?:png|jpg|jpeg|gif|svg|ico|webp|txt|xml)$).*)"],
};
