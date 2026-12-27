import { Prisma, PrismaClient } from "@prisma/client";

export type TenantTransactionClient = Prisma.TransactionClient;

export function createPrismaClient(databaseUrl: string): PrismaClient {
  return new PrismaClient({
    datasources: { db: { url: databaseUrl } },
    log: ["warn", "error"],
  });
}

/**
 * Runs tenant-owned queries in one transaction and sets the PostgreSQL
 * transaction-local tenant context used by Row-Level Security policies.
 */
export async function withTenantTransaction<T>(
  prisma: PrismaClient,
  tenantId: string,
  callback: (tx: TenantTransactionClient) => Promise<T>,
  userId?: string,
): Promise<T> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;
    if (userId) {
      await tx.$executeRaw`SELECT set_config('app.current_user_id', ${userId}, true)`;
    }
    return callback(tx);
  });
}

/**
 * 用户所有权事务：设置事务级 app.current_user_id，供以 userId 为所有权键的
 * RLS 策略（如 PlatformSubscriptionOrder、TenantMember 本人读）使用。
 * GUC 为事务级（is_local=true），连接归还连接池后不残留。
 */
export async function withUserTransaction<T>(
  prisma: PrismaClient,
  userId: string,
  callback: (tx: TenantTransactionClient) => Promise<T>,
): Promise<T> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.current_user_id', ${userId}, true)`;
    return callback(tx);
  });
}

/**
 * 平台事务：必须传入以 llx_platform 角色连接的独立 Prisma client。
 * 平台权限由数据库角色区分，不使用可自设的 GUC 开关；调用点仅限已通过
 * 平台权限校验或内部任务密钥校验的路径，并须在静态扫描清单中登记。
 */
export async function withPlatformTransaction<T>(
  platformPrisma: PrismaClient,
  callback: (tx: TenantTransactionClient) => Promise<T>,
): Promise<T> {
  return platformPrisma.$transaction(callback);
}
