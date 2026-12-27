#!/usr/bin/env node
/**
 * 正式安装初始化：创建主站店铺与总部管理员，不写任何示例商品/订单。
 * 读取 .env 中的 DATABASE_URL、PLATFORM_ADMIN_EMAIL/PASSWORD、
 * PUBLIC_STOREFRONT_URL、NEXT_PUBLIC_TENANT_SLUG。
 * 可重复运行：已存在则更新名称/管理员密码，不重复建店。
 */
import { existsSync, readFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";
import argon2 from "argon2";

if (existsSync(".env")) {
  for (const line of readFileSync(".env", "utf8").split("\n")) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && !process.env[m[1]]) {
      let value = m[2].trim();
      // install.sh 对含空格的值加双引号（systemd 口径），这里还原
      if (value.startsWith('"') && value.endsWith('"')) {
        value = value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
      }
      process.env[m[1]] = value;
    }
  }
}

const slug = (process.env.NEXT_PUBLIC_TENANT_SLUG ?? "main").trim().toLowerCase();
const storeName = process.env.MAIN_STORE_NAME?.trim() || "主站";
const adminEmail = process.env.PLATFORM_ADMIN_EMAIL?.trim().toLowerCase();
const adminPassword = process.env.PLATFORM_ADMIN_PASSWORD;
const hostname = (() => {
  try { return new URL(process.env.PUBLIC_STOREFRONT_URL ?? "").hostname; } catch { return ""; }
})();

if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(slug)) throw new Error("NEXT_PUBLIC_TENANT_SLUG 格式不正确");
if (!adminEmail || !adminPassword || adminPassword.length < 12) {
  throw new Error("请先在 .env 填写 PLATFORM_ADMIN_EMAIL 与至少 12 位的 PLATFORM_ADMIN_PASSWORD");
}

const prisma = new PrismaClient();
try {
  const tenant = await prisma.tenant.upsert({
    where: { slug },
    update: { name: storeName, status: "ACTIVE" },
    create: {
      slug, name: storeName, mode: "INDEPENDENT", status: "ACTIVE",
      defaultCurrency: "CNY", timezone: "Asia/Shanghai",
      hierarchyPath: "/", depth: 0,
    },
  });
  await prisma.tenant.update({ where: { id: tenant.id }, data: { hierarchyPath: `/${tenant.id}/` } });

  if (hostname && hostname !== "localhost") {
    await prisma.tenantDomain.upsert({
      where: { hostname },
      update: { tenantId: tenant.id, verified: true, verifiedAt: new Date(), domainStatus: "ACTIVE", verificationStatus: "VERIFIED", isPrimary: true, activatedAt: new Date() },
      create: {
        tenantId: tenant.id, hostname, verified: true, verifiedAt: new Date(),
        domainType: "CUSTOM", domainStatus: "ACTIVE", verificationStatus: "VERIFIED",
        isPrimary: true, activatedAt: new Date(), seoTitle: storeName,
      },
    });
  }

  const passwordHash = await argon2.hash(adminPassword, {
    type: argon2.argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1,
  });
  const adminUser = await prisma.user.upsert({
    where: { email: adminEmail },
    update: { passwordHash, status: "ACTIVE", emailVerifiedAt: new Date() },
    create: { email: adminEmail, passwordHash, displayName: "总部管理员", status: "ACTIVE", emailVerifiedAt: new Date() },
  });
  await prisma.platformAdmin.upsert({
    where: { userId: adminUser.id },
    update: { role: "SUPER_ADMIN", status: "ACTIVE" },
    create: { userId: adminUser.id, role: "SUPER_ADMIN", status: "ACTIVE" },
  });

  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${tenant.id}, true)`;
    await tx.tenantBrand.upsert({
      where: { tenantId: tenant.id },
      update: { brandName: storeName },
      create: { tenantId: tenant.id, brandName: storeName, template: "simple" },
    });
    await tx.tenantMember.upsert({
      where: { tenantId_email: { tenantId: tenant.id, email: adminEmail } },
      update: { userId: adminUser.id, role: "OWNER", status: "ACTIVE", acceptedAt: new Date() },
      create: { tenantId: tenant.id, userId: adminUser.id, email: adminEmail, role: "OWNER", status: "ACTIVE", acceptedAt: new Date() },
    });
  });

  console.log(`主站已初始化：${storeName}（标识 ${slug}${hostname ? `，域名 ${hostname}` : ""}），总部管理员 ${adminEmail}。`);
  console.log("首次登录后请修改管理员密码并绑定双因素认证。");
} finally {
  await prisma.$disconnect();
}
