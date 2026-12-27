import { createHash, randomBytes } from "node:crypto";
import type {
  PlatformAdmin,
  PrismaClient,
  Session,
  Tenant,
  TenantMember,
  TenantMemberRole,
  User,
} from "@prisma/client";
import argon2 from "argon2";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { ApiConfig } from "./config.js";
import { withTenantTransaction } from "./db.js";
import { AppError } from "./errors.js";
import { authHash } from "./secret.js";

export const SESSION_COOKIE = "llx_session";

export type TenantPermission =
  | "members.read"
  | "members.manage"
  | "products.read"
  | "products.manage"
  | "orders.read"
  | "orders.manage"
  | "customers.read"
  | "settings.manage"
  | "finance.read"
  | "finance.manage";

export type PlatformPermission =
  | "platform.tenants.read"
  | "platform.tenants.manage"
  | "platform.users.read"
  | "platform.users.manage"
  | "platform.audit.read";

const tenantPermissions: Record<TenantMemberRole, TenantPermission[]> = {
  OWNER: [
    "members.read",
    "members.manage",
    "products.read",
    "products.manage",
    "orders.read",
    "orders.manage",
    "customers.read",
    "settings.manage",
    "finance.read",
    "finance.manage",
  ],
  ADMIN: [
    "members.read",
    "members.manage",
    "products.read",
    "products.manage",
    "orders.read",
    "orders.manage",
    "customers.read",
    "settings.manage",
    "finance.read",
    "finance.manage",
  ],
  OPERATOR: ["products.read", "products.manage", "orders.read", "orders.manage", "customers.read"],
  SUPPORT: ["orders.read", "customers.read"],
  FINANCE: ["orders.read", "finance.read", "finance.manage"],
  // 只读财务：可查看支付列表/截图/流水/回调，任何写操作均无权限。
  FINANCE_READONLY: ["orders.read", "finance.read"],
};

const platformPermissions: Record<PlatformAdmin["role"], PlatformPermission[]> = {
  SUPER_ADMIN: [
    "platform.tenants.read",
    "platform.tenants.manage",
    "platform.users.read",
    "platform.users.manage",
    "platform.audit.read",
  ],
  ADMIN: ["platform.tenants.read", "platform.tenants.manage", "platform.users.read", "platform.users.manage", "platform.audit.read"],
  SUPPORT: ["platform.tenants.read", "platform.users.read"],
};

export function permissionsForTenantRole(role: TenantMemberRole): TenantPermission[] {
  return [...tenantPermissions[role]];
}

export function permissionsForPlatformRole(role: PlatformAdmin["role"]): PlatformPermission[] {
  return [...platformPermissions[role]];
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export async function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, {
    type: argon2.argon2id,
    memoryCost: 19_456,
    timeCost: 2,
    parallelism: 1,
  });
}

export async function verifyPassword(passwordHash: string | null, password: string): Promise<boolean> {
  if (!passwordHash) return false;
  try {
    return await argon2.verify(passwordHash, password);
  } catch {
    return false;
  }
}

/**
 * 用户不存在时用固定 dummy 哈希做等成本验证，避免响应时间泄露邮箱是否注册。
 * 该哈希对应一个随机未知口令，不对应任何真实账户。
 */
const DUMMY_PASSWORD_HASH =
  "$argon2id$v=19$m=19456,t=2,p=1$fX/gcbvQO4gNvORIoklSGA$y+21geENB5t23x46HWy6Xxr+Xx6QXJ+UX5AIwz1O5FA";

export async function verifyPasswordDummy(password: string): Promise<false> {
  await verifyPassword(DUMMY_PASSWORD_HASH, password);
  return false;
}

export function createOpaqueToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export interface AuthContext {
  user: User;
  session: Session;
  platformAdmin: PlatformAdmin | null;
  usedCookie: boolean;
}

function readSessionToken(req: FastifyRequest): { token: string; usedCookie: boolean } | null {
  const authorization = req.headers.authorization;
  if (typeof authorization === "string" && authorization.startsWith("Bearer ")) {
    const token = authorization.slice("Bearer ".length).trim();
    if (token) return { token, usedCookie: false };
  }

  const cookieToken = (req as FastifyRequest & { cookies?: Record<string, string | undefined> })
    .cookies?.[SESSION_COOKIE];
  if (cookieToken) return { token: cookieToken, usedCookie: true };
  return null;
}

export async function requireUser(
  req: FastifyRequest,
  prisma: PrismaClient,
): Promise<AuthContext> {
  const credential = readSessionToken(req);
  if (!credential) {
    throw new AppError(401, "UNAUTHORIZED", "请先登录");
  }

  const session = await prisma.session.findUnique({
    where: { tokenHash: hashToken(credential.token) },
    include: { user: { include: { platformAdmin: true } } },
  });

  if (
    !session ||
    session.revokedAt ||
    session.expiresAt <= new Date() ||
    session.user.status !== "ACTIVE"
  ) {
    throw new AppError(401, "UNAUTHORIZED", "登录状态已失效，请重新登录");
  }

  if (Date.now() - session.lastSeenAt.getTime() > 60 * 60 * 1000) {
    await prisma.session.update({
      where: { id: session.id },
      data: { lastSeenAt: new Date() },
    });
  }

  const { platformAdmin, ...user } = session.user;
  return {
    user,
    session,
    platformAdmin: platformAdmin?.status === "ACTIVE" ? platformAdmin : null,
    usedCookie: credential.usedCookie,
  };
}

export function assertCsrf(req: FastifyRequest, auth: AuthContext): void {
  if (!auth.usedCookie) return;
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return;
  if (req.headers["x-llx-csrf"] !== "1") {
    throw new AppError(403, "CSRF_CHECK_FAILED", "请求缺少 CSRF 校验头");
  }
}

export function setSessionCookie(
  reply: FastifyReply,
  token: string,
  config: ApiConfig,
): void {
  reply.setCookie(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: "lax",
    path: "/",
    maxAge: config.sessionTtlDays * 24 * 60 * 60,
  });
}

export function clearSessionCookie(reply: FastifyReply, config: ApiConfig): void {
  reply.clearCookie(SESSION_COOKIE, {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: "lax",
    path: "/",
  });
}

export async function createSession(
  prisma: PrismaClient,
  user: User,
  req: FastifyRequest,
  config: ApiConfig,
): Promise<string> {
  const token = createOpaqueToken();
  const ip = req.ip || "unknown";
  await prisma.session.create({
    data: {
      userId: user.id,
      tokenHash: hashToken(token),
      expiresAt: new Date(Date.now() + config.sessionTtlDays * 24 * 60 * 60 * 1000),
      // 未知 IP 存 null 而非 hash("unknown")：否则所有未知来源会被当成
      // 同一个“已知 IP”，异常检测既误报新 IP 又把失败聚到同一来源。
      ipHash:
        ip === "unknown"
          ? null
          : authHash(config.authHashKey, ip),
      userAgent: req.headers["user-agent"]?.slice(0, 512),
    },
  });
  return token;
}

export async function createAuthToken(
  prisma: PrismaClient,
  userId: string,
  purpose: "EMAIL_VERIFICATION" | "PASSWORD_RESET" | "LOGIN_CHALLENGE",
  ttlMinutes: number,
): Promise<string> {
  const token = createOpaqueToken();
  await prisma.$transaction([
    prisma.authToken.updateMany({
      where: { userId, purpose, usedAt: null },
      data: { usedAt: new Date() },
    }),
    prisma.authToken.create({
      data: {
        userId,
        purpose,
        tokenHash: hashToken(token),
        expiresAt: new Date(Date.now() + ttlMinutes * 60 * 1000),
      },
    }),
  ]);
  return token;
}

export async function ensureTenantCustomer(
  prisma: PrismaClient,
  tenant: Tenant,
  user: User,
): Promise<void> {
  await withTenantTransaction(prisma, tenant.id, async (tx) => {
    await tx.tenantCustomer.upsert({
      where: { tenantId_userId: { tenantId: tenant.id, userId: user.id } },
      update: { lastSeenAt: new Date() },
      create: {
        tenantId: tenant.id,
        userId: user.id,
        displayName: user.displayName,
        lastSeenAt: new Date(),
      },
    });

    const invitedMember = await tx.tenantMember.findUnique({
      where: { tenantId_email: { tenantId: tenant.id, email: user.email } },
    });
    if (
      invitedMember?.status === "INVITED" &&
      (!invitedMember.userId || invitedMember.userId === user.id)
    ) {
      await tx.tenantMember.update({
        where: { id: invitedMember.id },
        data: { userId: user.id, status: "ACTIVE", acceptedAt: new Date() },
      });
    }
  });
}

export async function requireTenantPermission(
  prisma: PrismaClient,
  tenant: Tenant,
  auth: AuthContext,
  permission: TenantPermission,
): Promise<TenantMember> {
  const member = await withTenantTransaction(prisma, tenant.id, (tx) =>
    tx.tenantMember.findFirst({
      where: { tenantId: tenant.id, userId: auth.user.id, status: "ACTIVE" },
    }),
  );

  if (!member || !tenantPermissions[member.role].includes(permission)) {
    throw new AppError(403, "FORBIDDEN", "没有执行此操作的权限");
  }
  return member;
}

export function requirePlatformPermission(
  auth: AuthContext,
  permission: PlatformPermission,
): PlatformAdmin {
  if (!auth.platformAdmin || !platformPermissions[auth.platformAdmin.role].includes(permission)) {
    throw new AppError(403, "FORBIDDEN", "没有平台管理权限");
  }
  return auth.platformAdmin;
}

export async function writeTenantAudit(
  prisma: PrismaClient,
  tenantId: string,
  actorId: string,
  action: string,
  targetType: string,
  targetId?: string,
  detail?: Record<string, unknown>,
): Promise<void> {
  await withTenantTransaction(prisma, tenantId, (tx) =>
    tx.auditLog.create({
      data: {
        tenantId,
        actorType: "USER",
        actorId,
        action,
        targetType,
        targetId,
        detail: detail as never,
      },
    }),
  );
}

export async function writePlatformAudit(
  prisma: PrismaClient,
  actorId: string,
  action: string,
  targetType: string,
  targetId?: string,
  detail?: Record<string, unknown>,
): Promise<void> {
  await prisma.platformAuditLog.create({
    data: {
      actorType: "USER",
      actorId,
      action,
      targetType,
      targetId,
      detail: detail as never,
    },
  });
}

export function publicUser(user: User) {
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    avatarUrl: user.avatarUrl,
    // 个人偏好随会话下发，后台导航/日期无需先打开个人设置即可生效。
    locale: user.locale,
    timezone: user.timezone,
    status: user.status,
    emailVerified: Boolean(user.emailVerifiedAt),
    mfaEnabled: user.mfaEnabled,
    createdAt: user.createdAt,
  };
}
