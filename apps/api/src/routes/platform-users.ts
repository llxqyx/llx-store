import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  assertCsrf,
  requirePlatformPermission,
  requireUser,
} from "../auth.js";
import { withTenantTransaction } from "../db.js";
import { AppError, badRequest, notFound } from "../errors.js";

/**
 * 总部用户权限：已注册用户列表、搜索、角色与状态管理、冻结/恢复。
 *
 * 权限模型：
 * - 查看（platform.users.read）：SUPER_ADMIN / ADMIN / SUPPORT；
 * - 管理（platform.users.manage）：SUPER_ADMIN / ADMIN，SUPPORT 只读；
 * - ADMIN 只能管理普通用户与 SUPPORT 角色，不能触碰 ADMIN /
 *   SUPER_ADMIN 账号，也不能授予 ADMIN 以上角色；
 * - 只有 SUPER_ADMIN 能授予/撤销 SUPER_ADMIN 或修改超级管理员；
 * - 不能冻结/降级自己，不能冻结/降级/停用最后一名有效超级管理员。
 *
 * 冻结 = User.status 置 DISABLED 并在同一事务撤销全部会话与未用
 * 认证令牌；登录与会话校验本就拒绝非 ACTIVE 用户，恢复后需重新登录。
 * 店铺成员角色（TenantMember）与总部角色（PlatformAdmin）分开管理，
 * 商家/分站身份不在此混同。跨店成员只读经 llx_platform 平台连接
 * （迁移 20261227160000 的 SELECT 策略），成员写回经对应租户事务。
 */

const listQuerySchema = z.object({
  q: z.string().trim().max(120).optional(),
  status: z.enum(["ACTIVE", "DISABLED"]).optional(),
  platformRole: z.enum(["SUPER_ADMIN", "ADMIN", "SUPPORT", "NONE"]).optional(),
  verified: z.enum(["true", "false"]).optional(),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

const updateUserSchema = z
  .object({
    status: z.enum(["ACTIVE", "DISABLED"]).optional(),
    platformRole: z.enum(["SUPER_ADMIN", "ADMIN", "SUPPORT", "NONE"]).optional(),
    platformStatus: z.enum(["ACTIVE", "DISABLED"]).optional(),
    reason: z.string().trim().max(500).optional(),
  })
  .refine(
    (value) => value.status || value.platformRole || value.platformStatus,
    "至少提供一个要更新的字段",
  );

const updateMembershipSchema = z
  .object({
    role: z
      .enum(["OWNER", "ADMIN", "OPERATOR", "SUPPORT", "FINANCE", "FINANCE_READONLY"])
      .optional(),
    status: z.enum(["INVITED", "ACTIVE", "DISABLED"]).optional(),
  })
  .refine((value) => value.role || value.status, "至少提供一个要更新的字段");

export function registerPlatformUserRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  platformPrisma: PrismaClient,
): void {
  app.get("/v1/admin/platform/users", async (req) => {
    const auth = await requireUser(req, prisma);
    requirePlatformPermission(auth, "platform.users.read");
    const query = listQuerySchema.parse(req.query);

    const where: Record<string, unknown> = {};
    if (query.status) where.status = query.status;
    if (query.verified === "true") where.emailVerifiedAt = { not: null };
    if (query.verified === "false") where.emailVerifiedAt = null;
    if (query.q) {
      where.OR = [
        { email: { contains: query.q, mode: "insensitive" } },
        { displayName: { contains: query.q, mode: "insensitive" } },
        { id: query.q },
      ];
    }
    if (query.platformRole) {
      const admins = await prisma.platformAdmin.findMany({
        where: query.platformRole === "NONE" ? {} : { role: query.platformRole },
        select: { userId: true },
      });
      const adminUserIds = admins.map((item) => item.userId);
      where.id =
        query.platformRole === "NONE"
          ? { notIn: adminUserIds }
          : { in: adminUserIds };
    }

    const [total, users, summaryTotal, summaryActive, summaryDisabled, summaryVerified, summaryAdmins] =
      await Promise.all([
        prisma.user.count({ where: where as never }),
        prisma.user.findMany({
          where: where as never,
          orderBy: [{ createdAt: "desc" }],
          skip: (query.page - 1) * query.pageSize,
          take: query.pageSize,
          select: {
            id: true,
            email: true,
            displayName: true,
            avatarUrl: true,
            status: true,
            emailVerifiedAt: true,
            mfaEnabled: true,
            lastLoginAt: true,
            createdAt: true,
          },
        }),
        prisma.user.count(),
        prisma.user.count({ where: { status: "ACTIVE" } }),
        prisma.user.count({ where: { status: "DISABLED" } }),
        prisma.user.count({ where: { emailVerifiedAt: { not: null } } }),
        prisma.platformAdmin.count({ where: { status: "ACTIVE" } }),
      ]);

    const userIds = users.map((user) => user.id);
    const [platformAdmins, memberships] = userIds.length
      ? await Promise.all([
          prisma.platformAdmin.findMany({
            where: { userId: { in: userIds } },
            select: { userId: true, role: true, status: true },
          }),
          platformPrisma.tenantMember.findMany({
            where: { userId: { in: userIds } },
            orderBy: [{ createdAt: "asc" }],
            select: {
              id: true,
              tenantId: true,
              userId: true,
              role: true,
              status: true,
            },
          }),
        ])
      : [[], []];
    const tenantIds = [...new Set(memberships.map((item) => item.tenantId))];
    const tenants = tenantIds.length
      ? await platformPrisma.tenant.findMany({
          where: { id: { in: tenantIds } },
          select: { id: true, name: true, slug: true, status: true },
        })
      : [];
    const tenantById = new Map(tenants.map((tenant) => [tenant.id, tenant]));
    const adminByUserId = new Map(platformAdmins.map((item) => [item.userId, item]));

    return {
      items: users.map((user) => ({
        id: user.id,
        email: user.email,
        displayName: user.displayName,
        avatarUrl: user.avatarUrl,
        status: user.status,
        emailVerified: Boolean(user.emailVerifiedAt),
        mfaEnabled: user.mfaEnabled,
        lastLoginAt: user.lastLoginAt,
        createdAt: user.createdAt,
        platformRole: adminByUserId.get(user.id)?.role ?? null,
        platformStatus: adminByUserId.get(user.id)?.status ?? null,
        isSelf: user.id === auth.user.id,
        memberships: memberships
          .filter((item) => item.userId === user.id)
          .map((item) => ({
            id: item.id,
            tenantId: item.tenantId,
            tenantName: tenantById.get(item.tenantId)?.name ?? item.tenantId,
            tenantSlug: tenantById.get(item.tenantId)?.slug ?? null,
            tenantStatus: tenantById.get(item.tenantId)?.status ?? null,
            role: item.role,
            status: item.status,
          })),
      })),
      total,
      page: query.page,
      pageSize: query.pageSize,
      summary: {
        total: summaryTotal,
        active: summaryActive,
        disabled: summaryDisabled,
        verified: summaryVerified,
        platformAdmins: summaryAdmins,
      },
    };
  });

  app.patch("/v1/admin/platform/users/:userId", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const actor = requirePlatformPermission(auth, "platform.users.manage");
    const params = z.object({ userId: z.string().min(1).max(128) }).parse(req.params);
    const body = updateUserSchema.parse(req.body);

    const result = await prisma.$transaction(async (tx) => {
      const target = await tx.user.findUnique({
        where: { id: params.userId },
        include: { platformAdmin: true },
      });
      if (!target) throw notFound("用户不存在");

      const isSelf = target.id === auth.user.id;
      const targetRole = target.platformAdmin?.role ?? null;
      const actorIsSuper = actor.role === "SUPER_ADMIN";

      if (isSelf && (body.status === "DISABLED" || body.platformStatus === "DISABLED")) {
        throw badRequest("不能冻结或停用自己的账号");
      }
      if (isSelf && body.platformRole && body.platformRole !== targetRole) {
        throw badRequest("不能修改自己的总部角色");
      }
      if (!actorIsSuper) {
        if (targetRole === "SUPER_ADMIN" || targetRole === "ADMIN") {
          throw new AppError(403, "FORBIDDEN", "只有超级管理员可以管理管理员账号");
        }
        if (body.platformRole === "SUPER_ADMIN" || body.platformRole === "ADMIN") {
          throw new AppError(403, "FORBIDDEN", "只有超级管理员可以授予管理员角色");
        }
      }
      if (body.platformStatus && !target.platformAdmin && !body.platformRole) {
        throw badRequest("该用户没有总部角色，不能设置总部状态");
      }

      // 最后一名有效超级管理员保护：冻结、撤销/降级、停用均拒绝。
      const losesSuper =
        targetRole === "SUPER_ADMIN" &&
        target.platformAdmin?.status === "ACTIVE" &&
        target.status === "ACTIVE" &&
        (body.status === "DISABLED" ||
          body.platformStatus === "DISABLED" ||
          (body.platformRole && body.platformRole !== "SUPER_ADMIN"));
      if (losesSuper) {
        const activeSupers = await tx.platformAdmin.count({
          where: { role: "SUPER_ADMIN", status: "ACTIVE" },
        });
        if (activeSupers <= 1) {
          throw badRequest("至少需要保留一名有效超级管理员");
        }
      }

      let user = target;
      if (body.status && body.status !== target.status) {
        user = await tx.user.update({
          where: { id: target.id },
          data: { status: body.status },
          include: { platformAdmin: true },
        });
        if (body.status === "DISABLED") {
          // 冻结立即生效：撤销全部会话与未用认证令牌，恢复后重新登录。
          await tx.session.updateMany({
            where: { userId: target.id, revokedAt: null },
            data: { revokedAt: new Date() },
          });
          await tx.authToken.updateMany({
            where: { userId: target.id, usedAt: null },
            data: { usedAt: new Date() },
          });
        }
      }

      let platformAdmin = user.platformAdmin;
      if (body.platformRole === "NONE") {
        if (platformAdmin) {
          await tx.platformAdmin.delete({ where: { userId: target.id } });
          platformAdmin = null;
        }
      } else if (body.platformRole || body.platformStatus) {
        platformAdmin = await tx.platformAdmin.upsert({
          where: { userId: target.id },
          update: {
            ...(body.platformRole ? { role: body.platformRole } : {}),
            ...(body.platformStatus ? { status: body.platformStatus } : {}),
          },
          create: {
            userId: target.id,
            role: body.platformRole ?? "SUPPORT",
            status: body.platformStatus ?? "ACTIVE",
          },
        });
      }

      await tx.platformAuditLog.create({
        data: {
          actorType: "USER",
          actorId: auth.user.id,
          action: "platform.user.updated",
          targetType: "User",
          targetId: target.id,
          detail: {
            email: target.email,
            statusFrom: target.status,
            statusTo: user.status,
            platformRoleFrom: targetRole,
            platformRoleTo: platformAdmin?.role ?? null,
            platformStatusTo: platformAdmin?.status ?? null,
            reason: body.reason ?? null,
          } as never,
        },
      });

      return { user, platformAdmin };
    });

    return {
      id: result.user.id,
      email: result.user.email,
      displayName: result.user.displayName,
      status: result.user.status,
      platformRole: result.platformAdmin?.role ?? null,
      platformStatus: result.platformAdmin?.status ?? null,
    };
  });

  app.patch("/v1/admin/platform/users/:userId/memberships/:memberId", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    requirePlatformPermission(auth, "platform.users.manage");
    const params = z
      .object({
        userId: z.string().min(1).max(128),
        memberId: z.string().min(1).max(128),
      })
      .parse(req.params);
    const body = updateMembershipSchema.parse(req.body);

    const member = await platformPrisma.tenantMember.findFirst({
      where: { id: params.memberId, userId: params.userId },
      select: { id: true, tenantId: true, role: true, status: true },
    });
    if (!member) throw notFound("店铺成员不存在");

    const updated = await withTenantTransaction(prisma, member.tenantId, async (tx) => {
      const current = await tx.tenantMember.findFirst({
        where: { id: member.id, tenantId: member.tenantId },
      });
      if (!current) throw notFound("店铺成员不存在");

      const removesOwner =
        current.role === "OWNER" &&
        current.status === "ACTIVE" &&
        ((body.role && body.role !== "OWNER") || (body.status && body.status !== "ACTIVE"));
      if (removesOwner) {
        const activeOwners = await tx.tenantMember.count({
          where: { tenantId: member.tenantId, role: "OWNER", status: "ACTIVE" },
        });
        if (activeOwners <= 1) {
          throw badRequest("店铺至少需要保留一名有效所有者");
        }
      }

      const next = await tx.tenantMember.update({
        where: { id: current.id },
        data: body,
        select: { id: true, tenantId: true, role: true, status: true },
      });
      await tx.auditLog.create({
        data: {
          tenantId: member.tenantId,
          actorType: "USER",
          actorId: auth.user.id,
          action: "platform.user.membership.updated",
          targetType: "TenantMember",
          targetId: current.id,
          detail: {
            userId: params.userId,
            roleFrom: current.role,
            roleTo: next.role,
            statusFrom: current.status,
            statusTo: next.status,
          } as never,
        },
      });
      return next;
    });

    return updated;
  });
}
