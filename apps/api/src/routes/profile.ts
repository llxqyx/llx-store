import type { PrismaClient, Tenant, User } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { assertCsrf, requireUser, type AuthContext } from "../auth.js";
import type { ApiConfig } from "../config.js";
import { withTenantTransaction, withUserTransaction } from "../db.js";
import { AppError, badRequest, notFound } from "../errors.js";
import {
  buildUserAvatarObjectKey,
  createUploadUrl,
  deleteStoredObject,
  normalizeContentType,
  sanitizeFilename,
  useLocalStorage,
  validateUpload,
} from "../storage-service.js";
import { finalizeStorageAsset, finalizeUserAvatarAsset } from "../storage-finalize.js";
import {
  isValidIanaTimeZone,
  normalizeNotificationPrefs,
  SUPPORTED_LOCALES,
} from "../profile-preferences.js";

export {
  DEFAULT_NOTIFICATION_PREFS,
  normalizeNotificationPrefs,
  SUPPORTED_LOCALES,
  type NotificationPrefs,
} from "../profile-preferences.js";
import { tryResolveTenant } from "../tenant.js";

/**
 * 后台个人设置（总部平台管理员 / 分站成员 / 商家成员共用）。
 *
 * 权限模型：
 * - 只操作会话本人（auth.user.id），接口不接受 userId 参数，
 *   任何人（含总部管理员）都不能经此接口改他人的资料；
 * - 必须是后台账号：总部平台管理员，或当前店铺的 ACTIVE 成员
 *   （任意角色，含只读财务——个人资料与业务权限无关）；
 *   普通客户账号返回 403；
 * - 登录用户名（email）不可改：PATCH 用 strict 模式，未知字段
 *   （email / avatarUrl / role 等）一律 400，杜绝顺带提权或
 *   绕过上传校验写入任意头像 URL；
 * - 头像只能走上传流程：声明校验 -> 直传 -> 完成时复用存储资产
 *   的魔数校验、病毒扫描与图片重编码（storage-finalize）；
 *   新资产归属用户本人（UserAvatarAsset），总部管理员无店铺
 *   上下文也可上传；历史店铺头像资产仍可完成，但必须本人创建；
 * - 每次变更写平台审计，只记录变更字段名与范围，
 *   不记录手机、简介等资料值本身。
 */

const noControlChars = (value: string) => !/[\u0000-\u001f\u007f]/.test(value);

const notificationPrefsSchema = z
  .object({
    email: z.boolean().optional(),
    order: z.boolean().optional(),
    system: z.boolean().optional(),
    marketing: z.boolean().optional(),
    // 安全通知不可关闭：传 false 直接拒绝，而不是静默忽略。
    security: z.literal(true, { message: "安全通知不可关闭" }).optional(),
  })
  .strict();

const updateProfileSchema = z
  .object({
    displayName: z
      .string()
      .trim()
      .min(1, "显示名字不能为空")
      .max(80)
      .refine(noControlChars, "显示名字不能包含控制字符")
      .optional(),
    bio: z
      .string()
      .trim()
      .max(500)
      .refine(noControlChars, "简介不能包含控制字符")
      .nullable()
      .optional(),
    phone: z
      .string()
      .trim()
      .max(24)
      .regex(/^\+?[0-9][0-9\s-]{4,22}$/, "手机号格式不正确")
      .nullable()
      .optional(),
    locale: z.enum(SUPPORTED_LOCALES).optional(),
    timezone: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .refine(isValidIanaTimeZone, "时区不正确，请选择标准时区")
      .optional(),
    notificationPrefs: notificationPrefsSchema.optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, "至少提供一个要更新的字段");

const avatarUploadSchema = z
  .object({
    filename: z.string().trim().min(1).max(255),
    contentType: z.string().trim().min(1).max(120),
    // 头像上限 5 MB（严于通用图片 10 MB）。
    sizeBytes: z.number().int().positive().max(5 * 1024 * 1024, "头像不能超过 5 MB"),
  })
  .strict();

interface ProfileContext {
  auth: AuthContext;
  tenant: Tenant | null;
  tenantRole: string | null;
  scope: "platform" | "tenant";
}

function serializeProfile(user: User) {
  return {
    displayName: user.displayName,
    avatarUrl: user.avatarUrl,
    bio: user.bio,
    phone: user.phone,
    locale: user.locale,
    timezone: user.timezone,
    notificationPrefs: normalizeNotificationPrefs(user.notificationPrefs),
  };
}

export function registerProfileRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  config: ApiConfig,
): void {
  async function requireAdminProfile(req: Parameters<typeof requireUser>[0]): Promise<ProfileContext> {
    const auth = await requireUser(req, prisma);
    const tenant = await tryResolveTenant(req, prisma, config);
    let tenantRole: string | null = null;
    if (tenant) {
      const member = await withTenantTransaction(prisma, tenant.id, (tx) =>
        tx.tenantMember.findFirst({
          where: { tenantId: tenant.id, userId: auth.user.id, status: "ACTIVE" },
          select: { role: true },
        }),
      );
      tenantRole = member?.role ?? null;
    }
    if (!auth.platformAdmin && !tenantRole) {
      throw new AppError(
        403,
        "FORBIDDEN",
        "只有后台账号可以访问个人设置；商家/分站成员请在所属店铺的后台中打开",
      );
    }
    return { auth, tenant, tenantRole, scope: auth.platformAdmin ? "platform" : "tenant" };
  }

  function accountView(ctx: ProfileContext) {
    const user = ctx.auth.user;
    return {
      // 登录用户名只读展示，个人设置不提供修改入口。
      email: user.email,
      emailVerified: Boolean(user.emailVerifiedAt),
      mfaEnabled: user.mfaEnabled,
      createdAt: user.createdAt,
      lastLoginAt: user.lastLoginAt,
      platformRole: ctx.auth.platformAdmin?.role ?? null,
      tenantRole: ctx.tenantRole,
      tenant: ctx.tenant ? { slug: ctx.tenant.slug, name: ctx.tenant.name } : null,
    };
  }

  /**
   * 撤销本人旧头像资产：移除/更换后旧公开链接立即失效（状态 REVOKED，
   * 公开接口只放行 READY），并尽力删除对象。历史店铺资产可能被其他
   * 位置引用，不在此删除，只清 User.avatarUrl 引用。
   */
  async function revokeOwnAvatarAsset(userId: string, avatarUrl: string | null): Promise<string | null> {
    const match = avatarUrl?.match(/\/v1\/storage\/public-avatar\/([^/?#]+)/);
    if (!match) return null;
    const assetId = decodeURIComponent(match[1]);
    const asset = await withUserTransaction(prisma, userId, (tx) =>
      tx.userAvatarAsset.findFirst({ where: { id: assetId, userId } }),
    );
    if (!asset || asset.status !== "READY") return null;
    await withUserTransaction(prisma, userId, (tx) =>
      tx.userAvatarAsset.update({
        where: { id: asset.id },
        data: { status: "REVOKED", publicUrl: null },
      }),
    );
    await deleteStoredObject(config, asset.objectKey).catch(() => undefined);
    return asset.id;
  }

  app.get("/v1/admin/profile", async (req) => {
    const ctx = await requireAdminProfile(req);
    return { profile: serializeProfile(ctx.auth.user), account: accountView(ctx) };
  });

  app.patch(
    "/v1/admin/profile",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (req) => {
      const ctx = await requireAdminProfile(req);
      assertCsrf(req, ctx.auth);
      const body = updateProfileSchema.parse(req.body);
      const current = ctx.auth.user;

      const data: Record<string, unknown> = {};
      if (body.displayName !== undefined) data.displayName = body.displayName;
      if (body.bio !== undefined) data.bio = body.bio === "" ? null : body.bio;
      if (body.phone !== undefined) {
        data.phone = body.phone === null ? null : body.phone.replace(/[\s-]/g, "");
      }
      if (body.locale !== undefined) data.locale = body.locale;
      if (body.timezone !== undefined) data.timezone = body.timezone;
      if (body.notificationPrefs !== undefined) {
        data.notificationPrefs = {
          ...normalizeNotificationPrefs(current.notificationPrefs),
          ...body.notificationPrefs,
          security: true,
        };
      }

      const changedFields = Object.keys(data).filter((field) => {
        const before = (current as unknown as Record<string, unknown>)[field];
        return JSON.stringify(before ?? null) !== JSON.stringify(data[field] ?? null);
      });

      const updated = await prisma.$transaction(async (tx) => {
        const user = await tx.user.update({ where: { id: current.id }, data });
        if (changedFields.length) {
          await tx.platformAuditLog.create({
            data: {
              actorType: "USER",
              actorId: current.id,
              action: "admin.profile_updated",
              targetType: "User",
              targetId: current.id,
              // 只记字段名与范围，不记资料值（手机/简介等）。
              detail: { changedFields, scope: ctx.scope, tenantId: ctx.tenant?.id ?? null },
            },
          });
        }
        return user;
      });

      return { profile: serializeProfile(updated), account: accountView(ctx), changedFields };
    },
  );

  app.post(
    "/v1/admin/profile/avatar/uploads",
    { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
    async (req) => {
      const ctx = await requireAdminProfile(req);
      assertCsrf(req, ctx.auth);
      const body = avatarUploadSchema.parse(req.body);
      const contentType = normalizeContentType(body.contentType);
      // 声明阶段校验与商品图片一致：仅 JPEG/PNG/WebP/GIF/AVIF，
      // SVG 拒绝，头像上限 5 MB；真实内容在直传与完成时按魔数复核。
      validateUpload({
        kind: "IMAGE",
        filename: body.filename,
        contentType,
        sizeBytes: body.sizeBytes,
        visibility: "PUBLIC",
      });
      const filename = sanitizeFilename(body.filename);
      // 资产归属用户本人而非店铺：总部管理员无店铺上下文也可上传，
      // 店铺成员的头像也不再混入店铺存储被他人管理/删除。
      const asset = await withUserTransaction(prisma, ctx.auth.user.id, (tx) =>
        tx.userAvatarAsset.create({
          data: {
            userId: ctx.auth.user.id,
            status: "PENDING",
            bucket: useLocalStorage(config) ? "local-storage" : config.s3Bucket,
            objectKey: buildUserAvatarObjectKey({ userId: ctx.auth.user.id, filename }),
            originalName: filename,
            contentType,
            sizeBytes: body.sizeBytes,
          },
        }),
      );
      const uploadUrl = await createUploadUrl(config, asset);
      return { asset: { id: asset.id }, uploadUrl, method: "PUT", expiresInSeconds: 900 };
    },
  );

  app.post(
    "/v1/admin/profile/avatar/complete",
    { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
    async (req) => {
      const ctx = await requireAdminProfile(req);
      assertCsrf(req, ctx.auth);
      const body = z.object({ assetId: z.string().min(1).max(128) }).strict().parse(req.body);
      // 新资产：本人名下的 UserAvatarAsset。只能完成自己的资产，
      // 挪用他人资产与不存在统一 404，不泄露资产是否存在。
      const avatarAsset = await withUserTransaction(prisma, ctx.auth.user.id, (tx) =>
        tx.userAvatarAsset.findFirst({
          where: { id: body.assetId, userId: ctx.auth.user.id },
        }),
      );
      let finalizedId: string;
      let publicUrl: string | null;
      let assetScope: "user" | "tenant-legacy";
      if (avatarAsset) {
        // 魔数复核/扫描 fail-closed/重编码剥离 EXIF 与商品图片共用。
        const finalized = await finalizeUserAvatarAsset(prisma, config, avatarAsset);
        finalizedId = finalized.id;
        publicUrl = finalized.publicUrl;
        assetScope = "user";
      } else if (ctx.tenant) {
        // 历史兼容：旧版头像挂在当前店铺 StorageAsset 下，已声明未完成
        // 的资产仍可完成；同样必须本人创建且为图片，不能挪用他人文件。
        const legacy = await withTenantTransaction(prisma, ctx.tenant.id, (tx) =>
          tx.storageAsset.findFirst({ where: { id: body.assetId, tenantId: ctx.tenant!.id } }),
        );
        if (!legacy || legacy.createdById !== ctx.auth.user.id || legacy.kind !== "IMAGE") {
          throw notFound("头像文件不存在");
        }
        const finalized = await finalizeStorageAsset(prisma, config, legacy);
        finalizedId = finalized.id;
        publicUrl = finalized.publicUrl;
        assetScope = "tenant-legacy";
      } else {
        throw notFound("头像文件不存在");
      }
      if (!publicUrl) throw badRequest("头像上传完成但未返回访问地址，请重试");
      const previousAvatarUrl = ctx.auth.user.avatarUrl;
      const updated = await prisma.$transaction(async (tx) => {
        const user = await tx.user.update({
          where: { id: ctx.auth.user.id },
          data: { avatarUrl: publicUrl },
        });
        await tx.platformAuditLog.create({
          data: {
            actorType: "USER",
            actorId: ctx.auth.user.id,
            action: "admin.profile_avatar_updated",
            targetType: "User",
            targetId: ctx.auth.user.id,
            detail: {
              assetId: finalizedId,
              assetScope,
              scope: ctx.scope,
              tenantId: ctx.tenant?.id ?? null,
            },
          },
        });
        return user;
      });
      if (previousAvatarUrl && previousAvatarUrl !== publicUrl) {
        await revokeOwnAvatarAsset(ctx.auth.user.id, previousAvatarUrl);
      }
      return { profile: serializeProfile(updated), account: accountView(ctx) };
    },
  );

  app.delete("/v1/admin/profile/avatar", async (req) => {
    const ctx = await requireAdminProfile(req);
    assertCsrf(req, ctx.auth);
    if (!ctx.auth.user.avatarUrl) {
      return { profile: serializeProfile(ctx.auth.user), account: accountView(ctx) };
    }
    const revokedAssetId = await revokeOwnAvatarAsset(ctx.auth.user.id, ctx.auth.user.avatarUrl);
    const updated = await prisma.$transaction(async (tx) => {
      const user = await tx.user.update({
        where: { id: ctx.auth.user.id },
        data: { avatarUrl: null },
      });
      await tx.platformAuditLog.create({
        data: {
          actorType: "USER",
          actorId: ctx.auth.user.id,
          action: "admin.profile_avatar_removed",
          targetType: "User",
          targetId: ctx.auth.user.id,
          detail: { assetId: revokedAssetId, scope: ctx.scope, tenantId: ctx.tenant?.id ?? null },
        },
      });
      return user;
    });
    return { profile: serializeProfile(updated), account: accountView(ctx) };
  });
}
