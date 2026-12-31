import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { dateKey, rankBranches, toCsv, toExcelXml, zonedDateKey, zonedDayStart, type BranchRankRow } from "../analytics-service.js";
import { requireTenantPermission, requireUser } from "../auth.js";
import type { ApiConfig } from "../config.js";
import { withTenantTransaction } from "../db.js";
import { resolveTenant } from "../tenant.js";
import { merchantShopTenantIds, tenantKind } from "../store-access.js";

const paidStatuses = ["PAID", "PROCESSING", "FULFILLED", "PARTIALLY_REFUNDED", "REFUNDED"] as const;

export function registerAnalyticsRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  config: ApiConfig,
  platformPrisma: PrismaClient = prisma,
): void {
  app.get("/v1/admin/analytics", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    const member = await requireTenantPermission(prisma, tenant, auth, "finance.read");
    const query = z
      .object({ days: z.coerce.number().int().min(1).max(365).default(30) })
      .parse(req.query);
    const since = new Date(Date.now() - query.days * 24 * 60 * 60 * 1000);

    const timeZone = tenant.timezone || "Asia/Shanghai";
    const todayStart = zonedDayStart(new Date(), timeZone);
    const data = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const [orders, refunds, customers, products, tickets, reviews, todayCustomers, recentOrders] = await Promise.all([
        tx.order.findMany({
          where: { tenantId: tenant.id, createdAt: { gte: since } },
          include: { items: true },
          orderBy: { createdAt: "asc" },
        }),
        tx.refund.findMany({
          where: { tenantId: tenant.id, createdAt: { gte: since }, status: "SUCCEEDED" },
          include: { payment: { select: { method: true } } },
        }),
        tx.tenantCustomer.count({ where: { tenantId: tenant.id, createdAt: { gte: since } } }),
        tx.product.findMany({
          where: { tenantId: tenant.id },
          select: { id: true, name: true, sku: true, stock: true, reservedStock: true, status: true },
        }),
        tx.supportTicket.groupBy({
          by: ["status"],
          where: { tenantId: tenant.id },
          _count: { _all: true },
        }),
        tx.productReview.aggregate({
          where: { tenantId: tenant.id, status: "APPROVED" },
          _avg: { rating: true },
          _count: { _all: true },
        }),
        tx.tenantCustomer.count({ where: { tenantId: tenant.id, createdAt: { gte: todayStart } } }),
        tx.order.findMany({
          where: { tenantId: tenant.id },
          orderBy: { createdAt: "desc" },
          take: 8,
          select: { id: true, orderNo: true, email: true, status: true, totalMinor: true, currency: true, createdAt: true },
        }),
      ]);
      return { orders, refunds, customers, products, tickets, reviews, todayCustomers, recentOrders };
    });

    const paidOrders = data.orders.filter((order) =>
      (paidStatuses as readonly string[]).includes(order.status),
    );
    const revenueMinor = paidOrders.reduce((sum, order) => sum + order.totalMinor, 0);
    // LLX Pay TEST 测试退款不计入正式财务统计（隔离口径见 llx-pay-service）。
    const refundMinor = data.refunds
      .filter((refund) => refund.payment?.method !== "llx-pay-test")
      .reduce((sum, refund) => sum + refund.amountMinor, 0);
    const trendMap = new Map<string, { date: string; orders: number; revenueMinor: number }>();
    for (let index = query.days - 1; index >= 0; index -= 1) {
      const date = zonedDateKey(new Date(Date.now() - index * 24 * 60 * 60 * 1000), timeZone);
      trendMap.set(date, { date, orders: 0, revenueMinor: 0 });
    }
    for (const order of paidOrders) {
      const item = trendMap.get(zonedDateKey(order.createdAt, timeZone));
      if (item) {
        item.orders += 1;
        item.revenueMinor += order.totalMinor;
      }
    }

    const productMap = new Map<string, { name: string; quantity: number; revenueMinor: number }>();
    for (const order of paidOrders) {
      for (const item of order.items) {
        const current = productMap.get(item.productId) ?? {
          name: item.productName,
          quantity: 0,
          revenueMinor: 0,
        };
        current.quantity += item.quantity;
        current.revenueMinor += item.lineTotalMinor;
        productMap.set(item.productId, current);
      }
    }

    const statusMap = new Map<string, number>();
    for (const order of data.orders) {
      statusMap.set(order.status, (statusMap.get(order.status) ?? 0) + 1);
    }

    const todayOrders = data.orders.filter((order) => order.createdAt >= todayStart);
    const todayPaid = todayOrders.filter((order) =>
      (paidStatuses as readonly string[]).includes(order.status));

    // 分站排行（真实聚合，脱敏：只回店铺名/标识/单数/销售额）：
    // 平台管理员看全部正常分站；本店 OWNER/ADMIN 看本店+下级；其他角色只看本店。
    const isPlatform = Boolean(auth.platformAdmin);
    const canSeeSubtree = isPlatform || member.role === "OWNER" || member.role === "ADMIN";
    const selfKindRow = await prisma.tenant.findUnique({
      where: { id: tenant.id },
      select: { merchantShop: { select: { id: true } }, storeSubscription: { select: { id: true } } },
    }).catch(() => null);
    let branchScope: "platform" | "subtree" | "self" = "self";
    let branchTenants: Array<{ id: string; name: string; slug: string; status: string; parentTenantId: string | null; merchantShop: { id: string } | null; storeSubscription: { id: string } | null }> = [{ id: tenant.id, name: tenant.name, slug: tenant.slug, status: tenant.status, parentTenantId: tenant.parentTenantId ?? null, merchantShop: selfKindRow?.merchantShop ?? null, storeSubscription: selfKindRow?.storeSubscription ?? null }];
    if (isPlatform) {
      branchScope = "platform";
      branchTenants = await prisma.tenant.findMany({
        where: { status: "ACTIVE" },
        orderBy: { createdAt: "asc" },
        take: 2000,
        select: { id: true, name: true, slug: true, status: true, parentTenantId: true, merchantShop: { select: { id: true } }, storeSubscription: { select: { id: true } } },
      });
    } else if (canSeeSubtree && tenant.hierarchyPath && tenant.hierarchyPath !== "/") {
      branchScope = "subtree";
      branchTenants = await prisma.tenant.findMany({
        where: {
          status: "ACTIVE",
          OR: [{ id: tenant.id }, { hierarchyPath: { startsWith: tenant.hierarchyPath } }],
        },
        orderBy: [{ depth: "asc" }, { createdAt: "asc" }],
        take: 2000,
        select: { id: true, name: true, slug: true, status: true, parentTenantId: true, merchantShop: { select: { id: true } }, storeSubscription: { select: { id: true } } },
      });
    } else if (canSeeSubtree) {
      // hierarchyPath 未回填的旧店铺：按 parentTenantId 逐层收集下级。
      branchScope = "subtree";
      const all = await prisma.tenant.findMany({
        where: { status: "ACTIVE" },
        take: 2000,
        select: { id: true, name: true, slug: true, status: true, parentTenantId: true, merchantShop: { select: { id: true } }, storeSubscription: { select: { id: true } } },
      });
      const byParent = new Map<string, typeof all>();
      for (const row of all) {
        if (!row.parentTenantId) continue;
        byParent.set(row.parentTenantId, [...(byParent.get(row.parentTenantId) ?? []), row]);
      }
      const collected = new Map<string, (typeof branchTenants)[number]>();
      const self = all.find((row) => row.id === tenant.id);
      if (self) collected.set(self.id, self);
      const queue = [tenant.id];
      while (queue.length && collected.size <= 200) {
        const parentId = queue.shift() as string;
        for (const child of byParent.get(parentId) ?? []) {
          if (!collected.has(child.id)) {
            collected.set(child.id, child);
            queue.push(child.id);
          }
        }
      }
      if (collected.size) branchTenants = [...collected.values()];
    }
    const merchantShopIds = await merchantShopTenantIds(platformPrisma, branchTenants.map((r) => r.id));
    // 商家独立店铺与主站不算分站：分站数与分站排行只统计真分站
    // （有套餐订阅或非商家下级店铺），商家店铺在商家管理中查看。
    const trueBranches = branchTenants.filter(
      (row) => tenantKind({ isMerchantShop: Boolean(row.merchantShop) || merchantShopIds.has(row.id), parentTenantId: row.parentTenantId, hasSubscription: Boolean(row.storeSubscription) }) === "BRANCH",
    );
    const branchTruncated = trueBranches.length > 200;
    const branchRows: BranchRankRow[] = [];
    for (const branch of trueBranches.slice(0, 200)) {
      // 逐店在该店 RLS 上下文内只取聚合，不取客户/订单明细。
      const aggregate = await withTenantTransaction(prisma, branch.id, async (tx) => {
        const [allOrders, paid] = await Promise.all([
          tx.order.count({ where: { tenantId: branch.id, createdAt: { gte: since } } }),
          tx.order.aggregate({
            where: {
              tenantId: branch.id,
              createdAt: { gte: since },
              status: { in: [...paidStatuses] },
            },
            _count: { _all: true },
            _sum: { totalMinor: true },
          }),
        ]);
        return { allOrders, paid };
      });
      branchRows.push({
        tenantId: branch.id,
        name: branch.name,
        slug: branch.slug,
        status: branch.status,
        isCurrent: branch.id === tenant.id,
        orders: aggregate.allOrders,
        paidOrders: aggregate.paid._count._all,
        revenueMinor: aggregate.paid._sum.totalMinor ?? 0,
      });
    }

    return {
      days: query.days,
      timeZone,
      summary: {
        today: {
          date: zonedDateKey(new Date(), timeZone),
          orders: todayOrders.length,
          paidOrders: todayPaid.length,
          revenueMinor: todayPaid.reduce((sum, order) => sum + order.totalMinor, 0),
          newCustomers: data.todayCustomers,
        },
        orders: data.orders.length,
        paidOrders: paidOrders.length,
        revenueMinor,
        refundMinor,
        netRevenueMinor: revenueMinor - refundMinor,
        averageOrderMinor: paidOrders.length ? Math.round(revenueMinor / paidOrders.length) : 0,
        newCustomers: data.customers,
        conversionRate: data.orders.length ? paidOrders.length / data.orders.length : 0,
        averageRating: data.reviews._avg.rating ?? 0,
        reviewCount: data.reviews._count._all,
      },
      trend: [...trendMap.values()],
      orderStatuses: [...statusMap.entries()].map(([status, count]) => ({ status, count })),
      topProducts: [...productMap.values()]
        .sort((a, b) => b.revenueMinor - a.revenueMinor)
        .slice(0, 10),
      lowStock: data.products
        .map((product) => ({
          ...product,
          availableStock: Math.max(product.stock - product.reservedStock, 0),
        }))
        .filter((product) => product.status === "ACTIVE" && product.availableStock <= 10)
        .sort((a, b) => a.availableStock - b.availableStock)
        .slice(0, 20),
      supportTickets: data.tickets.map((item) => ({
        status: item.status,
        count: item._count._all,
      })),
      branchCount: trueBranches.length,
      branchScope,
      branchTruncated,
      branchRanking: rankBranches(branchRows, 10),
      recentActivity: data.recentOrders.map((order) => ({
        type: "order" as const,
        id: order.id,
        orderNo: order.orderNo,
        email: order.email,
        status: order.status,
        totalMinor: order.totalMinor,
        currency: order.currency,
        createdAt: order.createdAt.toISOString(),
      })),
    };
  });

  app.get("/v1/admin/exports/:type", async (req, reply) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    const member = await requireTenantPermission(prisma, tenant, auth, "finance.read");
    const params = z
      .object({ type: z.enum(["orders", "products", "customers", "finance"]) })
      .parse(req.params);

    const query = z.object({ format: z.enum(["csv", "xls"]).default("csv") }).parse(req.query);
    const table = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      if (params.type === "orders") {
        const orders = await tx.order.findMany({
          where: { tenantId: tenant.id },
          orderBy: { createdAt: "desc" },
          take: 10000,
        });
        return { headers: 
          ["订单号", "邮箱", "状态", "小计", "优惠", "运费", "税费", "总额", "币种", "创建时间"],
          rows: orders.map((order) => [
            order.orderNo,
            order.email,
            order.status,
            order.subtotalMinor / 100,
            order.discountMinor / 100,
            order.shippingMinor / 100,
            order.taxMinor / 100,
            order.totalMinor / 100,
            order.currency,
            order.createdAt.toISOString(),
          ]) };
      }
      if (params.type === "products") {
        const products = await tx.product.findMany({
          where: { tenantId: tenant.id },
          orderBy: { createdAt: "desc" },
          take: 10000,
        });
        return { headers: 
          ["商品", "SKU", "类型", "状态", "价格", "币种", "库存", "预留库存", "创建时间"],
          rows: products.map((product) => [
            product.name,
            product.sku,
            product.kind,
            product.status,
            product.priceMinor / 100,
            product.currency,
            product.stock,
            product.reservedStock,
            product.createdAt.toISOString(),
          ]) };
      }
      if (params.type === "customers") {
        const customers = await tx.tenantCustomer.findMany({
          where: { tenantId: tenant.id },
          include: { user: { select: { email: true, displayName: true } } },
          orderBy: { createdAt: "desc" },
          take: 10000,
        });
        return { headers: 
          ["邮箱", "姓名", "状态", "创建时间"],
          rows: customers.map((customer) => [
            customer.user.email,
            customer.user.displayName,
            customer.status,
            customer.createdAt.toISOString(),
          ]) };
      }
      const [payments, refunds] = await Promise.all([
        tx.payment.findMany({
          where: { tenantId: tenant.id },
          include: { order: { select: { orderNo: true } } },
          orderBy: { createdAt: "desc" },
          take: 10000,
        }),
        tx.refund.findMany({
          where: { tenantId: tenant.id },
          include: { payment: { include: { order: { select: { orderNo: true } } } } },
          orderBy: { createdAt: "desc" },
          take: 10000,
        }),
      ]);
      return { headers: 
        ["类型", "订单号", "状态", "金额", "币种", "创建时间"],
        rows: [
          ...payments.map((payment) => [
            "支付",
            payment.order.orderNo,
            payment.status,
            payment.amountMinor / 100,
            payment.currency,
            payment.createdAt.toISOString(),
          ]),
          ...refunds.map((refund) => [
            "退款",
            refund.payment.order.orderNo,
            refund.status,
            -refund.amountMinor / 100,
            refund.currency,
            refund.createdAt.toISOString(),
          ]),
        ] };
    });

    const isExcel = query.format === "xls";
    return reply
      .header("content-type", isExcel ? "application/vnd.ms-excel; charset=utf-8" : "text/csv; charset=utf-8")
      .header(
        "content-disposition",
        `attachment; filename="llx-${params.type}-${dateKey(new Date())}.${isExcel ? "xls" : "csv"}"`,
      )
      .send(isExcel ? toExcelXml(table.headers, table.rows) : toCsv(table.headers, table.rows));
  });
}
