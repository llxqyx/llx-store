import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  assertCsrf,
  normalizeEmail,
  permissionsForPlatformRole,
  permissionsForTenantRole,
  publicUser,
  requirePlatformPermission,
  requireTenantPermission,
  requireUser,
  writePlatformAudit,
  writeTenantAudit,
} from "../auth.js";
import type { ApiConfig } from "../config.js";
import { withTenantTransaction, withUserTransaction } from "../db.js";
import { AppError, badRequest, conflict, notFound } from "../errors.js";
import { merchantShopTenantIds, storeSwitchAccess, tenantKind } from "../store-access.js";
import { planFeaturesWithDefaults } from "../commercial-service.js";
import { resolveTenant, tryResolveTenant } from "../tenant.js";

const slugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9-]{1,62}$/, "slug 只能包含小写字母、数字和连字符");

const createTenantSchema = z.object({
  slug: slugSchema,
  name: z.string().trim().min(1).max(120),
  mode: z.enum(["INDEPENDENT", "RESELLER", "WHITE_LABEL"]),
  status: z.enum(["PENDING", "ACTIVE", "SUSPENDED"]).default("PENDING"),
  defaultCurrency: z.string().trim().toUpperCase().length(3).default("CNY"),
  timezone: z.string().trim().min(1).max(80).default("Asia/Shanghai"),
  hostname: z.string().trim().toLowerCase().min(3).max(253).optional(),
});

const inviteMemberSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  role: z.enum(["OWNER", "ADMIN", "OPERATOR", "SUPPORT", "FINANCE", "FINANCE_READONLY"]),
});

const updateMemberSchema = z
  .object({
    role: z.enum(["OWNER", "ADMIN", "OPERATOR", "SUPPORT", "FINANCE", "FINANCE_READONLY"]).optional(),
    status: z.enum(["INVITED", "ACTIVE", "DISABLED"]).optional(),
  })
  .refine((value) => value.role || value.status, "至少提供一个要更新的字段");

const createProductSchema = z.object({
  categoryId: z.string().min(1).max(128).optional(),
  // 商家归属：缺省/空为店铺自营；指定时须为本店商家（商家≠分站）。
  merchantId: z.string().min(1).max(128).nullable().optional(),
  sku: z.string().trim().min(1).max(80),
  slug: slugSchema,
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(5000).optional(),
  kind: z.enum(["PHYSICAL", "CARD_KEY", "DIGITAL_FILE", "MEMBERSHIP", "SERVICE"]),
  fulfillmentMode: z.enum(["AUTO", "MANUAL", "SUPPLIER_API"]),
  status: z.enum(["DRAFT", "ACTIVE", "ARCHIVED"]).default("DRAFT"),
  priceMinor: z.number().int().nonnegative().max(2_147_483_647),
  compareAtPriceMinor: z.number().int().nonnegative().max(2_147_483_647).nullable().optional(),
  currency: z.string().trim().toUpperCase().length(3).default("CNY"),
  stock: z.number().int().nonnegative().max(2_147_483_647).default(0),
  sortOrder: z.number().int().min(-100000).max(100000).default(0),
});

export function registerAdminRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  config: ApiConfig,
  platformPrisma: PrismaClient = prisma,
): void {
  app.get("/v1/admin/me", async (req) => {
    const auth = await requireUser(req, prisma);
    // 总部管理员可在无店铺上下文时进入后台（个人设置、平台管理）；
    // 非总部账号无店铺上下文仍拒绝，店铺业务接口继续要求租户。
    const tenant = await tryResolveTenant(req, prisma, config);
    const member = tenant
      ? await withTenantTransaction(prisma, tenant.id, (tx) =>
          tx.tenantMember.findFirst({
            where: { tenantId: tenant.id, userId: auth.user.id, status: "ACTIVE" },
            select: { id: true, role: true, status: true },
          }),
        )
      : null;

    if (tenant && !member && !auth.platformAdmin) {
      throw new AppError(403, "FORBIDDEN", "没有该店铺的管理权限");
    }

    // 切换到了待开通/已停用店铺时 resolveTenant 不解析（经营接口继续
    // 404，不放宽隔离）。此处仅在已登录且确为该店成员或总部时返回
    // unavailableStore 明确提示，避免误报“店铺不存在”或卡在登录页；
    // 非成员非总部仍通用 404，不泄露店铺存在性。x-tenant-slug 在此
    // 只作提示定位，绝不作为授权依据（生产租户仍由已验证域名解析）。
    let unavailableStore = null;
    if (!tenant) {
      const slugHeader = req.headers["x-tenant-slug"];
      const slug = typeof slugHeader === "string" ? slugHeader.trim().toLowerCase() : "";
      if (/^[a-z0-9][a-z0-9-]{1,62}$/.test(slug)) {
        const target = await prisma.tenant.findUnique({
          where: { slug },
          select: { id: true, slug: true, name: true, mode: true, status: true },
        });
        if (target && target.status !== "ACTIVE") {
          const targetMember = await withTenantTransaction(prisma, target.id, (tx) =>
            tx.tenantMember.findFirst({
              where: { tenantId: target.id, userId: auth.user.id, status: "ACTIVE" },
              select: { role: true },
            }),
          );
          if (targetMember || auth.platformAdmin) {
            unavailableStore = {
              ...target,
              memberRole: targetMember?.role ?? null,
              access: storeSwitchAccess({
                status: target.status,
                isMember: Boolean(targetMember),
                isPlatformAdmin: Boolean(auth.platformAdmin),
              }),
            };
          }
        }
      }
      if (!unavailableStore && !auth.platformAdmin) {
        throw notFound("店铺不存在或域名尚未验证");
      }
    }

    // 主/分店后台分离口径：有订阅的店铺是分站后台（菜单按套餐），
    // 总部账号在无订阅主站/无店铺上下文时是总部后台。
    const subscription = tenant
      ? await withTenantTransaction(prisma, tenant.id, async (tx) => {
          const sub = await tx.storeSubscription.findUnique({ where: { tenantId: tenant.id } });
          if (!sub) return null;
          const plan = await tx.storePlan.findUnique({ where: { code: sub.planCode } });
          return {
            planCode: sub.planCode,
            planName: plan?.name ?? sub.planCode,
            status: sub.status,
            currentPeriodEnd: sub.currentPeriodEnd,
            features: planFeaturesWithDefaults(sub.planCode, (plan?.features ?? {}) as Record<string, unknown>),
          };
        }).catch(() => null)
      : null;
    const consoleType = subscription || !auth.platformAdmin ? "branch" : "platform";

    return {
      consoleType,
      subscription,
      user: publicUser(auth.user),
      tenant: tenant
        ? { slug: tenant.slug, name: tenant.name, mode: tenant.mode, status: tenant.status }
        : null,
      // 待开通/已停用店铺不下发经营权限，前端据 unavailableStore 提示并恢复默认店。
      tenantMember: member
        ? { ...member, permissions: permissionsForTenantRole(member.role) }
        : null,
      unavailableStore,
      platformAdmin: auth.platformAdmin
        ? {
            role: auth.platformAdmin.role,
            permissions: permissionsForPlatformRole(auth.platformAdmin.role),
          }
        : null,
    };
  });

  // 切换店铺前校验：前端必须先问服务端，switchable=false 时不得写入
  // 本机店铺标识或刷新。非成员非总部一律通用 404，不泄露店铺存在性；
  // 总部非成员、待开通、已停用均返回只读判定与明确提示，防越权切换。
  app.get("/v1/admin/store-switch-check", async (req) => {
    const auth = await requireUser(req, prisma);
    const query = z.object({ slug: slugSchema }).parse(req.query);
    const target = await prisma.tenant.findUnique({
      where: { slug: query.slug },
      select: { id: true, slug: true, name: true, mode: true, status: true },
    });
    if (!target) throw notFound("店铺不存在或域名尚未验证");
    const member = await withTenantTransaction(prisma, target.id, (tx) =>
      tx.tenantMember.findFirst({
        where: { tenantId: target.id, userId: auth.user.id, status: "ACTIVE" },
        select: { role: true },
      }),
    );
    if (!member && !auth.platformAdmin) {
      throw notFound("店铺不存在或域名尚未验证");
    }
    return {
      store: target,
      memberRole: member?.role ?? null,
      access: storeSwitchAccess({
        status: target.status,
        isMember: Boolean(member),
        isPlatformAdmin: Boolean(auth.platformAdmin),
      }),
    };
  });

  app.get("/v1/platform/tenants", async (req) => {
    const auth = await requireUser(req, prisma);
    requirePlatformPermission(auth, "platform.tenants.read");
    const tenants = await prisma.tenant.findMany({
      orderBy: { createdAt: "desc" },
      take: 100,
      select: {
        id: true,
        slug: true,
        name: true,
        mode: true,
        status: true,
        defaultCurrency: true,
        timezone: true,
        createdAt: true,
        parentTenantId: true,
        merchantShop: { select: { id: true } },
        storeSubscription: { select: { id: true } },
        domains: { select: { hostname: true, verified: true, domainType: true, domainStatus: true, verificationStatus: true, isPrimary: true } },
      },
    });
    // 附带切换判定：待开通/已停用与总部非成员店铺不可切换进入经营后台，
    // 总部在平台管理中处理状态；前端据此禁用切换并展示明确提示。
    const memberships = await withUserTransaction(prisma, auth.user.id, (tx) =>
      tx.tenantMember.findMany({
        where: { userId: auth.user.id, status: "ACTIVE" },
        select: { tenantId: true },
      }),
    );
    const memberTenantIds = new Set(memberships.map((row) => row.tenantId));
    const merchantShopIds = await merchantShopTenantIds(platformPrisma, tenants.map((t) => t.id));
    return {
      items: tenants.map(({ merchantShop, storeSubscription, ...tenant }) => ({
        ...tenant,
        // 店铺类型：商家独立店铺不是分站，前端切换列表与分站统计据此区分。
        kind: tenantKind({ isMerchantShop: Boolean(merchantShop) || merchantShopIds.has(tenant.id), parentTenantId: tenant.parentTenantId, hasSubscription: Boolean(storeSubscription) }),
        access: storeSwitchAccess({
          status: tenant.status,
          isMember: memberTenantIds.has(tenant.id),
          isPlatformAdmin: true,
        }),
      })),
    };
  });

  app.post("/v1/platform/tenants", async (req, reply) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    requirePlatformPermission(auth, "platform.tenants.manage");
    const body = createTenantSchema.parse(req.body);

    const tenant = await prisma.tenant.create({
      data: {
        slug: body.slug,
        name: body.name,
        mode: body.mode,
        status: body.status,
        defaultCurrency: body.defaultCurrency,
        timezone: body.timezone,
        domains: body.hostname
          ? { create: { hostname: body.hostname, verified: false, domainType: "CUSTOM", domainStatus: "PENDING_DNS", verificationStatus: "UNVERIFIED" } }
          : undefined,
      },
      select: {
        id: true,
        slug: true,
        name: true,
        mode: true,
        status: true,
        defaultCurrency: true,
        timezone: true,
        createdAt: true,
        domains: { select: { hostname: true, verified: true, domainType: true, domainStatus: true, verificationStatus: true, isPrimary: true } },
      },
    });

    await writePlatformAudit(prisma, auth.user.id, "tenant.created", "Tenant", tenant.id, {
      slug: tenant.slug,
      mode: tenant.mode,
    });

    return reply.code(201).send(tenant);
  });



  app.patch("/v1/platform/tenants/:tenantId/status", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    requirePlatformPermission(auth, "platform.tenants.manage");
    const params = z.object({ tenantId: z.string().min(1).max(128) }).parse(req.params);
    const body = z.object({
      status: z.enum(["PENDING", "ACTIVE", "SUSPENDED"]),
      reason: z.string().trim().max(300).optional(),
    }).parse(req.body);
    const existing = await prisma.tenant.findUnique({ where: { id: params.tenantId } });
    if (!existing) throw notFound("店铺不存在");
    const tenant = await prisma.tenant.update({
      where: { id: existing.id },
      data: { status: body.status },
      select: { id: true, slug: true, name: true, mode: true, status: true },
    });
    await writePlatformAudit(prisma, auth.user.id, "tenant.status_updated", "Tenant", tenant.id, {
      slug: tenant.slug,
      from: existing.status,
      to: tenant.status,
      reason: body.reason,
    });
    return { tenant, message: body.status === "ACTIVE" ? "店铺已审核通过并开通" : body.status === "SUSPENDED" ? "店铺已拒绝或停用" : "店铺已改为待审核" };
  });

  app.post("/v1/store-applications", async (req, reply) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const body = z.object({
      slug: slugSchema,
      name: z.string().trim().min(1).max(120),
      contactEmail: z.string().trim().toLowerCase().email().max(254).optional(),
    }).parse(req.body);
    const existing = await prisma.tenant.findUnique({ where: { slug: body.slug }, select: { id: true } });
    if (existing) throw conflict("店铺标识已被使用，请换一个");
    const tenant = await prisma.tenant.create({
      data: {
        slug: body.slug,
        name: body.name,
        mode: "RESELLER",
        status: "PENDING",
        defaultCurrency: "CNY",
        timezone: "Asia/Shanghai",
      },
      select: { id: true, slug: true, name: true, mode: true, status: true, createdAt: true },
    });
    try {
      await withTenantTransaction(prisma, tenant.id, async (tx) => {
        await tx.tenantMember.create({
          data: { tenantId: tenant.id, email: auth.user.email, userId: auth.user.id, role: "OWNER", status: "ACTIVE", acceptedAt: new Date() },
        });
        await tx.tenantBrand.create({
          data: { tenantId: tenant.id, brandName: body.name, template: "showcase", theme: "light", supportEmail: body.contactEmail ?? auth.user.email },
        });
      });
    } catch (error) {
      await prisma.tenant.delete({ where: { id: tenant.id } }).catch(() => undefined);
      throw error;
    }
    await writePlatformAudit(prisma, auth.user.id, "store.application_created", "Tenant", tenant.id, { slug: tenant.slug });
    return reply.code(201).send({ tenant, message: "分店申请已提交，等待平台审核开通" });
  });

  app.get("/v1/store-applications/mine", async (req) => {
    const auth = await requireUser(req, prisma);
    const applications = await prisma.platformAuditLog.findMany({
      where: { actorId: auth.user.id, action: "store.application_created", targetType: "Tenant" },
      orderBy: { createdAt: "desc" },
      select: { targetId: true },
    });
    const ids = applications.map((item) => item.targetId).filter((id): id is string => Boolean(id));
    const items = ids.length ? await prisma.tenant.findMany({
      where: { id: { in: ids } },
      orderBy: { createdAt: "desc" },
      select: { id: true, slug: true, name: true, mode: true, status: true, createdAt: true },
    }) : [];
    return {
      items: items.map((item) => ({
        ...item,
        access: storeSwitchAccess({
          status: item.status,
          isMember: true,
          isPlatformAdmin: Boolean(auth.platformAdmin),
        }),
      })),
    };
  });

  app.get("/v1/admin/members", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "members.read");

    const members = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.tenantMember.findMany({
        where: { tenantId: tenant.id },
        orderBy: [{ status: "asc" }, { createdAt: "asc" }],
        select: {
          id: true,
          email: true,
          role: true,
          status: true,
          userId: true,
          acceptedAt: true,
          createdAt: true,
        },
      }),
    );
    return { items: members };
  });

  app.post("/v1/admin/members", async (req, reply) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    const actor = await requireTenantPermission(prisma, tenant, auth, "members.manage");
    const body = inviteMemberSchema.parse(req.body);
    const email = normalizeEmail(body.email);

    if (body.role === "OWNER" && actor.role !== "OWNER") {
      throw new AppError(403, "FORBIDDEN", "只有店铺所有者可以邀请新的所有者");
    }

    const existingUser = await prisma.user.findUnique({ where: { email } });
    const member = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.tenantMember.findUnique({
        where: { tenantId_email: { tenantId: tenant.id, email } },
      });
      if (existing) throw conflict("该邮箱已经是店铺成员或已收到邀请");

      return tx.tenantMember.create({
        data: {
          tenantId: tenant.id,
          email,
          role: body.role,
          status: "INVITED",
          userId: existingUser?.id,
          invitedByUserId: auth.user.id,
        },
        select: {
          id: true,
          email: true,
          role: true,
          status: true,
          userId: true,
          createdAt: true,
        },
      });
    });

    await writeTenantAudit(prisma, tenant.id, auth.user.id, "member.invited", "TenantMember", member.id, {
      email,
      role: body.role,
    });

    return reply.code(201).send(member);
  });

  app.patch("/v1/admin/members/:memberId", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    const actor = await requireTenantPermission(prisma, tenant, auth, "members.manage");
    const params = z.object({ memberId: z.string().min(1).max(128) }).parse(req.params);
    const body = updateMemberSchema.parse(req.body);

    const updated = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const member = await tx.tenantMember.findFirst({
        where: { id: params.memberId, tenantId: tenant.id },
      });
      if (!member) throw notFound("店铺成员不存在");

      if ((member.role === "OWNER" || body.role === "OWNER") && actor.role !== "OWNER") {
        throw new AppError(403, "FORBIDDEN", "只有店铺所有者可以管理所有者角色");
      }

      const removesOwner =
        member.role === "OWNER" &&
        member.status === "ACTIVE" &&
        ((body.role && body.role !== "OWNER") || (body.status && body.status !== "ACTIVE"));
      if (removesOwner) {
        const activeOwners = await tx.tenantMember.count({
          where: { tenantId: tenant.id, role: "OWNER", status: "ACTIVE" },
        });
        if (activeOwners <= 1) {
          throw badRequest("店铺至少需要保留一名有效所有者");
        }
      }

      return tx.tenantMember.update({
        where: { id: member.id },
        data: body,
        select: {
          id: true,
          email: true,
          role: true,
          status: true,
          userId: true,
          acceptedAt: true,
          updatedAt: true,
        },
      });
    });

    await writeTenantAudit(prisma, tenant.id, auth.user.id, "member.updated", "TenantMember", updated.id, {
      role: updated.role,
      status: updated.status,
    });

    return updated;
  });

  app.get("/v1/admin/products", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "products.read");

    const products = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.product.findMany({
        where: { tenantId: tenant.id },
        orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
        take: 500,
        select: {
          id: true,
          sku: true,
          slug: true,
          name: true,
          description: true,
          categoryId: true,
          merchantId: true,
          kind: true,
          fulfillmentMode: true,
          status: true,
          priceMinor: true,
          currency: true,
          stock: true,
          reservedStock: true,
          sortOrder: true,
          createdAt: true,
          updatedAt: true,
          images: { orderBy: [{ isPrimary: "desc" }, { sortOrder: "asc" }], select: { id: true, url: true, altText: true, isPrimary: true } },
        },
      }),
    );
    return { items: products };
  });

  app.post("/v1/admin/products", async (req, reply) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "products.manage");
    const body = createProductSchema.parse(req.body);

    if (
      body.compareAtPriceMinor !== undefined &&
      body.compareAtPriceMinor !== null &&
      body.compareAtPriceMinor < body.priceMinor
    ) {
      throw badRequest("划线价不能低于售价");
    }

    const product = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      if (body.categoryId) {
        const category = await tx.category.findFirst({
          where: { id: body.categoryId, tenantId: tenant.id },
          select: { id: true },
        });
        if (!category) throw badRequest("商品分类不存在或不属于当前店铺");
      }
      if (body.merchantId) {
        const merchant = await tx.merchant.findFirst({
          where: { id: body.merchantId, tenantId: tenant.id },
          select: { id: true },
        });
        if (!merchant) throw badRequest("商家不存在或不属于当前店铺");
      }

      return tx.product.create({
        data: {
          tenantId: tenant.id,
          merchantId: body.merchantId ?? null,
          categoryId: body.categoryId,
          sku: body.sku,
          slug: body.slug,
          name: body.name,
          description: body.description,
          kind: body.kind,
          fulfillmentMode: body.fulfillmentMode,
          status: body.status,
          priceMinor: body.priceMinor,
          compareAtPriceMinor: body.compareAtPriceMinor,
          currency: body.currency,
          stock: body.stock,
          sortOrder: body.sortOrder,
        },
        select: {
          id: true,
          sku: true,
          slug: true,
          name: true,
          kind: true,
          fulfillmentMode: true,
          status: true,
          priceMinor: true,
          currency: true,
          stock: true,
          reservedStock: true,
          sortOrder: true,
          createdAt: true,
        },
      });
    });

    await writeTenantAudit(prisma, tenant.id, auth.user.id, "product.created", "Product", product.id, {
      sku: product.sku,
      status: product.status,
    });

    return reply.code(201).send(product);
  });
}
