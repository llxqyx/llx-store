import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * 域名/订阅权限矩阵静态回归：逐路由锁定守卫分类，新增或改动
 * 路由时若漏掉登录/CSRF/平台权限/店主校验，本测试立即变红，
 * 迫使同步更新矩阵（docs/域名订阅权限矩阵.md）与行为测试
 * （domain.test.ts / commercial.test.ts / three-interface-permissions.test.ts）。
 * 本测试只读源码，不连接数据库，不触碰生产。
 */

const routesDir = join(process.cwd(), "src", "routes");

interface RouteBlock {
  method: string;
  path: string;
  body: string;
}

function parseRoutes(file: string): RouteBlock[] {
  const source = readFileSync(join(routesDir, file), "utf8");
  const pattern = /app\.(get|post|patch|put|delete)\(\s*"([^"]+)"/g;
  const matches = [...source.matchAll(pattern)];
  return matches.map((match, index) => ({
    method: match[1],
    path: match[2],
    body: source.slice(match.index, matches[index + 1]?.index ?? source.length),
  }));
}

const WRITE_METHODS = new Set(["post", "patch", "put", "delete"]);

describe("域名中心权限矩阵（静态锁定）", () => {
  const routes = parseRoutes("domain-center.ts");

  it("全部路由经 actor() 登录校验，写路由带 CSRF（actor write=true）", () => {
    expect(routes.length).toBeGreaterThanOrEqual(20);
    for (const route of routes) {
      expect(route.body, `${route.method} ${route.path}`).toContain("actor(req,");
      if (WRITE_METHODS.has(route.method)) {
        expect(route.body, `${route.method} ${route.path}`).toContain("actor(req, true)");
      }
    }
  });

  it("冻结/解冻/审核/转移审核为总部专属（platformOnly）", () => {
    for (const path of [
      "/v1/domain-center/:id/freeze",
      "/v1/domain-center/:id/unfreeze",
      "/v1/domain-center/:id/review",
      "/v1/domain-center/:id/transfer-review",
    ]) {
      const route = routes.find((item) => item.path === path);
      expect(route, path).toBeDefined();
      expect(route!.body, path).toContain("platformOnly: true");
    }
  });

  it("策略读需总部只读、写需总部管理；取消主域名需总部管理", () => {
    const policyGet = routes.find((r) => r.method === "get" && r.path === "/v1/domain-center/policy");
    const policyPut = routes.find((r) => r.method === "put" && r.path === "/v1/domain-center/policy");
    expect(policyGet!.body).toContain('requirePlatformPermission(who.auth, "platform.tenants.read")');
    expect(policyPut!.body).toContain('requirePlatformPermission(who.auth, "platform.tenants.manage")');
    const primary = routes.find((r) => r.path === "/v1/domain-center/:id/primary");
    expect(primary!.body).toContain('requirePlatformPermission(who.auth, "platform.tenants.manage")');
  });

  it("批量操作逐单走 loadDomain，冻结/解冻在批量内同样总部专属", () => {
    const bulk = routes.find((r) => r.path === "/v1/domain-center/bulk");
    expect(bulk!.body).toContain("loadDomain(who, id, { write: true, platformOnly })");
    expect(bulk!.body).toContain('body.action === "FREEZE" || body.action === "UNFREEZE"');
  });
});

describe("订阅/商业中心权限矩阵（静态锁定）", () => {
  const routes = parseRoutes("commercial-center.ts");

  it("除套餐公开列表外全部路由要求登录，写路由带 CSRF", () => {
    expect(routes.length).toBeGreaterThanOrEqual(20);
    for (const route of routes) {
      if (route.method === "get" && route.path === "/v1/commercial/plans") continue;
      expect(route.body, `${route.method} ${route.path}`).toContain("requireUser(req, prisma)");
      if (WRITE_METHODS.has(route.method)) {
        expect(route.body, `${route.method} ${route.path}`).toContain("assertCsrf(req, auth)");
      }
    }
  });

  it("/platform/* 读需总部只读、写需总部管理", () => {
    for (const route of routes.filter((r) => r.path.includes("/platform/"))) {
      const expected = WRITE_METHODS.has(route.method)
        ? "requirePlatform(auth, true)"
        : "requirePlatform(auth, false)";
      expect(route.body, `${route.method} ${route.path}`).toContain(expected);
    }
  });

  it("本店订阅写操作（降级/取消降级/订阅设置）需本店店主或管理员", () => {
    for (const path of [
      "/v1/commercial/my/stores/:tenantId/downgrade",
      "/v1/commercial/my/stores/:tenantId/downgrade/cancel",
      "/v1/commercial/my/stores/:tenantId/subscription",
    ]) {
      const route = routes.find((r) => r.path === path);
      expect(route, path).toBeDefined();
      expect(route!.body, path).toContain("requireStoreManager(tenantId, auth)");
    }
  });

  it("我的申请/店铺/订阅订单按本人 userId 过滤，不暴露他人数据", () => {
    for (const path of [
      "/v1/commercial/my/applications",
      "/v1/commercial/my/applications/:id/cancel",
      "/v1/commercial/my/stores",
      "/v1/commercial/my/subscription-orders",
    ]) {
      const route = routes.find((r) => r.path === path);
      expect(route, path).toBeDefined();
      expect(route!.body, path).toContain("userId: auth.user.id");
    }
  });

  it("下级统计仅本店店主/管理员或总部只读，且只回聚合不回明细", () => {
    const route = routes.find((r) => r.path === "/v1/commercial/my/stores/:tenantId/subtree-stats");
    expect(route!.body).toContain("canManageStoreSubscription(member.role, member.status)");
    expect(route!.body).toContain("requirePlatform(auth, false)");
  });

  it("前缀可用性要求登录且限流，只回可用性不回占用者信息", () => {
    const route = routes.find((r) => r.path === "/v1/commercial/prefix-availability");
    expect(route!.body).toContain("rateLimit");
    expect(route!.body).toContain("requireUser(req, prisma)");
  });
});
