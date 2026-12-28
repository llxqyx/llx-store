import { NextResponse, type NextRequest } from "next/server";

// 已删除/未绑定/已停用的商家与分站域名直接返回 404，不再以 200 显示提示页，
// 避免搜索引擎与分享抓取把死域名当正常店铺。host-context 查询失败时放行，
// 不因 API 短暂故障误伤正常店铺。
export async function middleware(req: NextRequest) {
  const host = req.headers.get("host")?.split(":")[0]?.toLowerCase();
  if (!host) return NextResponse.next();
  try {
    const apiBase = (process.env.INTERNAL_API_URL ?? "http://127.0.0.1:4000").replace(/\/$/, "");
    const res = await fetch(`${apiBase}/v1/host-context`, {
      headers: { "x-forwarded-host": host },
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return NextResponse.next();
    const data = (await res.json()) as { kind?: string };
    if (data.kind === "unbound" || data.kind === "frozen") {
      const url = req.nextUrl.clone();
      url.pathname = "/domain-not-found";
      url.search = "";
      return NextResponse.rewrite(url, { status: 404 });
    }
  } catch {
    return NextResponse.next();
  }
  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|icon-192.png|.*\\.(?:png|jpg|jpeg|gif|svg|ico|webp|txt|xml)$).*)"],
};
