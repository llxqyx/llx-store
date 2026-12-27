import { PrismaClient } from "@prisma/client";
import argon2 from "argon2";

const prisma = new PrismaClient();

async function main(): Promise<void> {
  if (process.env.NODE_ENV === "production" && process.env.ALLOW_PRODUCTION_SEED !== "true") {
    throw new Error("生产环境默认禁止运行开发种子数据");
  }

  const tenant = await prisma.tenant.upsert({
    where: { slug: "demo" },
    update: {
      name: "LLX Demo Store",
      mode: "INDEPENDENT",
      status: "ACTIVE",
      defaultCurrency: "CNY",
      timezone: "Asia/Shanghai",
    },
    create: {
      slug: "demo",
      name: "LLX Demo Store",
      mode: "INDEPENDENT",
      status: "ACTIVE",
      defaultCurrency: "CNY",
      timezone: "Asia/Shanghai",
    },
  });

  await prisma.tenantDomain.upsert({
    where: { hostname: "demo.localhost" },
    update: {
      tenantId: tenant.id, verified: true, verifiedAt: new Date(),
      domainType: "SYSTEM_SUBDOMAIN", domainStatus: "ACTIVE",
      verificationStatus: "VERIFIED", activatedAt: new Date(), isPrimary: true,
    },
    create: {
      tenantId: tenant.id,
      hostname: "demo.localhost",
      verified: true,
      verifiedAt: new Date(),
      domainType: "SYSTEM_SUBDOMAIN",
      domainStatus: "ACTIVE",
      verificationStatus: "VERIFIED",
      activatedAt: new Date(),
      isPrimary: true,
    },
  });

  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${tenant.id}, true)`;

    const category = await tx.category.upsert({
      where: { tenantId_slug: { tenantId: tenant.id, slug: "digital" } },
      update: { name: "数字商品", active: true, sortOrder: 10 },
      create: {
        tenantId: tenant.id,
        slug: "digital",
        name: "数字商品",
        active: true,
        sortOrder: 10,
      },
    });

    const products = [
      {
        sku: "DEMO-CARD-001",
        slug: "demo-card-key",
        name: "演示激活码",
        description: "演示商品，支付后从加密卡密池自动发放。",
        kind: "CARD_KEY" as const,
        fulfillmentMode: "AUTO" as const,
        priceMinor: 1990,
        compareAtPriceMinor: 2990,
        stock: 100,
      },
      {
        sku: "DEMO-MEMBER-001",
        slug: "demo-membership",
        name: "演示月度会员",
        description: "演示商品，支付后自动开通 30 天会员权益。",
        kind: "MEMBERSHIP" as const,
        fulfillmentMode: "AUTO" as const,
        priceMinor: 2900,
        compareAtPriceMinor: null,
        stock: 0,
      },
      {
        sku: "DEMO-DIGITAL-001",
        slug: "demo-digital-file",
        name: "演示数字文件",
        description: "演示商品，支付后生成限时下载授权。",
        kind: "DIGITAL_FILE" as const,
        fulfillmentMode: "AUTO" as const,
        priceMinor: 1290,
        compareAtPriceMinor: null,
        stock: 100,
      },
      {
        sku: "DEMO-SUPPLIER-001",
        slug: "demo-supplier-card",
        name: "演示供应商激活码",
        description: "演示商品，支付后通过 Mock 供应商履约。",
        kind: "CARD_KEY" as const,
        fulfillmentMode: "SUPPLIER_API" as const,
        priceMinor: 2490,
        compareAtPriceMinor: null,
        stock: 100,
      },
      {
        sku: "DEMO-PHYSICAL-001",
        slug: "demo-physical",
        name: "演示实物商品",
        description: "演示商品，支付后进入发货队列。",
        kind: "PHYSICAL" as const,
        fulfillmentMode: "MANUAL" as const,
        priceMinor: 5990,
        compareAtPriceMinor: null,
        stock: 20,
      },
      {
        sku: "DEMO-SERVICE-001",
        slug: "demo-service",
        name: "演示人工服务",
        description: "演示商品，支付后进入人工履约队列。",
        kind: "SERVICE" as const,
        fulfillmentMode: "MANUAL" as const,
        priceMinor: 9900,
        compareAtPriceMinor: null,
        stock: 0,
      },
    ];

    for (const product of products) {
      await tx.product.upsert({
        where: { tenantId_sku: { tenantId: tenant.id, sku: product.sku } },
        update: {
          categoryId: category.id,
          slug: product.slug,
          name: product.name,
          description: product.description,
          kind: product.kind,
          fulfillmentMode: product.fulfillmentMode,
          status: "ACTIVE",
          priceMinor: product.priceMinor,
          compareAtPriceMinor: product.compareAtPriceMinor,
          currency: "CNY",
          stock: product.stock,
        },
        create: {
          tenantId: tenant.id,
          categoryId: category.id,
          ...product,
          status: "ACTIVE",
          currency: "CNY",
        },
      });
    }
    const seededProducts = await tx.product.findMany({
      where: { tenantId: tenant.id, sku: { in: products.map((product) => product.sku) } },
    });
    const productBySku = new Map(seededProducts.map((product) => [product.sku, product]));

    const serviceCategory = await tx.category.upsert({
      where: { tenantId_slug: { tenantId: tenant.id, slug: "services" } },
      update: { name: "数字服务", active: true, sortOrder: 20 },
      create: {
        tenantId: tenant.id,
        slug: "services",
        name: "数字服务",
        description: "人工处理与专业服务",
        active: true,
        sortOrder: 20,
      },
    });

    const serviceProduct = productBySku.get("DEMO-SERVICE-001");
    if (serviceProduct) {
      await tx.product.update({
        where: { id: serviceProduct.id },
        data: { categoryId: serviceCategory.id },
      });
    }

    const imageSeeds = [
      ["DEMO-CARD-001", "https://images.unsplash.com/photo-1550745165-9bc0b252726f?auto=format&fit=crop&w=1200&q=80", "演示激活码商品图"],
      ["DEMO-MEMBER-001", "https://images.unsplash.com/photo-1522071820081-009f0129c71c?auto=format&fit=crop&w=1200&q=80", "演示会员商品图"],
      ["DEMO-SERVICE-001", "https://images.unsplash.com/photo-1552664730-d307ca884978?auto=format&fit=crop&w=1200&q=80", "演示人工服务商品图"],
    ] as const;
    for (const [sku, url, altText] of imageSeeds) {
      const product = productBySku.get(sku);
      if (!product) continue;
      const existingImage = await tx.productImage.findFirst({
        where: { tenantId: tenant.id, productId: product.id, url },
      });
      if (!existingImage) {
        await tx.productImage.create({
          data: { tenantId: tenant.id, productId: product.id, url, altText, isPrimary: true },
        });
      }
    }

    const cardProduct = productBySku.get("DEMO-CARD-001");
    if (cardProduct) {
      await tx.productVariant.upsert({
        where: { tenantId_sku: { tenantId: tenant.id, sku: "DEMO-CARD-001-30D" } },
        update: { name: "30 天", priceMinor: 1990, compareAtPriceMinor: 2990, stock: 50, status: "ACTIVE" },
        create: {
          tenantId: tenant.id,
          productId: cardProduct.id,
          sku: "DEMO-CARD-001-30D",
          name: "30 天",
          options: { duration: "30 天" },
          priceMinor: 1990,
          compareAtPriceMinor: 2990,
          stock: 50,
          status: "ACTIVE",
          sortOrder: 10,
        },
      });
      await tx.productVariant.upsert({
        where: { tenantId_sku: { tenantId: tenant.id, sku: "DEMO-CARD-001-365D" } },
        update: { name: "365 天", priceMinor: 14900, compareAtPriceMinor: 19900, stock: 20, status: "ACTIVE" },
        create: {
          tenantId: tenant.id,
          productId: cardProduct.id,
          sku: "DEMO-CARD-001-365D",
          name: "365 天",
          options: { duration: "365 天" },
          priceMinor: 14900,
          compareAtPriceMinor: 19900,
          stock: 20,
          status: "ACTIVE",
          sortOrder: 20,
        },
      });
    }

    await tx.coupon.upsert({
      where: { tenantId_code: { tenantId: tenant.id, code: "WELCOME10" } },
      update: {
        name: "新客 9 折",
        type: "PERCENT",
        value: 10,
        currency: "CNY",
        minSubtotalMinor: 1000,
        maxDiscountMinor: 5000,
        active: true,
      },
      create: {
        tenantId: tenant.id,
        code: "WELCOME10",
        name: "新客 9 折",
        type: "PERCENT",
        value: 10,
        currency: "CNY",
        minSubtotalMinor: 1000,
        maxDiscountMinor: 5000,
        active: true,
      },
    });

    await tx.paymentProviderConfig.upsert({
      where: { tenantId_code: { tenantId: tenant.id, code: "mock" } },
      update: { name: "Mock 模拟支付", type: "MOCK", enabled: true, merchantId: "mock-merchant" },
      create: {
        tenantId: tenant.id,
        code: "mock",
        name: "Mock 模拟支付",
        type: "MOCK",
        enabled: true,
        merchantId: "mock-merchant",
      },
    });
    await tx.paymentProviderConfig.upsert({
      where: { tenantId_code: { tenantId: tenant.id, code: "epay" } },
      update: { name: "易支付（待配置）", type: "EPAY", enabled: false },
      create: {
        tenantId: tenant.id,
        code: "epay",
        name: "易支付（待配置）",
        type: "EPAY",
        enabled: false,
        config: { status: "waiting_for_provider_documentation" },
      },
    });

    const demoDigitalProduct = await tx.product.findUnique({
      where: { tenantId_sku: { tenantId: tenant.id, sku: "DEMO-DIGITAL-001" } },
    });
    if (demoDigitalProduct) {
      const existingAsset = await tx.digitalAsset.findFirst({
        where: { tenantId: tenant.id, productId: demoDigitalProduct.id, name: "演示数字文件" },
      });
      if (!existingAsset) {
        await tx.digitalAsset.create({
          data: {
            tenantId: tenant.id,
            productId: demoDigitalProduct.id,
            name: "演示数字文件",
            storageUrl: "https://example.com/llx-store-demo.txt",
            mimeType: "text/plain",
            active: true,
          },
        });
      }
    }

    const mockSupplier = await tx.supplier.upsert({
      where: { tenantId_code: { tenantId: tenant.id, code: "mock-supplier" } },
      update: { name: "Mock 供应商", type: "MOCK", enabled: true },
      create: {
        tenantId: tenant.id,
        code: "mock-supplier",
        name: "Mock 供应商",
        type: "MOCK",
        enabled: true,
      },
    });
    await tx.supplierProduct.upsert({
      where: {
        tenantId_supplierId_supplierSku: {
          tenantId: tenant.id,
          supplierId: mockSupplier.id,
          supplierSku: "MOCK-SUPPLIER-CARD-30D",
        },
      },
      update: {
        name: "Mock 供应商激活码 30 天",
        costMinor: 1200,
        stock: 100,
        active: true,
        lastSyncedAt: new Date(),
        localProductId: productBySku.get("DEMO-SUPPLIER-001")?.id,
      },
      create: {
        tenantId: tenant.id,
        supplierId: mockSupplier.id,
        supplierSku: "MOCK-SUPPLIER-CARD-30D",
        name: "Mock 供应商激活码 30 天",
        costMinor: 1200,
        currency: "CNY",
        stock: 100,
        active: true,
        lastSyncedAt: new Date(),
        localProductId: productBySku.get("DEMO-SUPPLIER-001")?.id,
      },
    });

    const membershipProduct = productBySku.get("DEMO-MEMBER-001");
    await tx.membershipPlan.upsert({
      where: { tenantId_code: { tenantId: tenant.id, code: "demo-monthly" } },
      update: {
        productId: membershipProduct?.id,
        name: "演示月度会员",
        durationDays: 30,
        level: 1,
        entitlements: { "member.discount": 0.05, "member.support": true },
        active: true,
      },
      create: {
        tenantId: tenant.id,
        productId: membershipProduct?.id,
        code: "demo-monthly",
        name: "演示月度会员",
        durationDays: 30,
        level: 1,
        entitlements: { "member.discount": 0.05, "member.support": true },
        active: true,
      },
    });

    const pluginSeeds = [
      { code: "telegram", name: "Telegram Bot", type: "TELEGRAM" as const, enabled: true, config: { mode: "mock", adminChatId: "demo-admin", status: "mock" } },
      { code: "st-api", name: "S+T API", type: "ST_API" as const, enabled: false, config: { status: "waiting_for_official_documentation" } },
      { code: "google", name: "Google 登录", type: "GOOGLE_OIDC" as const, enabled: false, config: { status: "waiting_for_oauth_config" } },
      { code: "qq", name: "QQ 登录", type: "QQ_LOGIN" as const, enabled: false, config: { status: "waiting_for_official_config" } },
      { code: "llx-id", name: "LLX ID 登录", type: "LLX_ID" as const, enabled: false, config: { status: "waiting_for_oidc_config" } },
    ];
    for (const plugin of pluginSeeds) {
      await tx.plugin.upsert({
        where: { tenantId_code: { tenantId: tenant.id, code: plugin.code } },
        update: { name: plugin.name, type: plugin.type, config: plugin.config },
        create: { tenantId: tenant.id, ...plugin },
      });
    }

    await tx.tenantCommerceSettings.upsert({
      where: { tenantId: tenant.id },
      create: {
        tenantId: tenant.id,
        shippingEnabled: true,
        defaultShippingMinor: 800,
        freeShippingThresholdMinor: 9900,
        shippingPerKgMinor: 200,
        remoteProvinces: ["新疆", "西藏", "青海", "内蒙古"],
        remoteSurchargeMinor: 1500,
        taxEnabled: true,
        taxRateBps: 600,
        pricesIncludeTax: true,
        taxOnShipping: true,
        invoiceEnabled: true,
      },
      update: {},
    });
    const existingRule = await tx.shippingRule.findFirst({
      where: { tenantId: tenant.id, name: "华东地区运费" },
    });
    if (!existingRule) {
      await tx.shippingRule.create({
        data: {
          tenantId: tenant.id,
          name: "华东地区运费",
          country: "CN",
          province: "上海",
          baseMinor: 600,
          freeThresholdMinor: 9900,
          perKgMinor: 100,
          priority: 10,
        },
      });
    }
    for (const [quoteCurrency, rateMicro] of [
      ["USD", 140000],
      ["EUR", 130000],
      ["JPY", 21000000],
      ["HKD", 1100000],
    ] as const) {
      await tx.exchangeRate.upsert({
        where: {
          tenantId_baseCurrency_quoteCurrency: {
            tenantId: tenant.id,
            baseCurrency: "CNY",
            quoteCurrency,
          },
        },
        create: { tenantId: tenant.id, baseCurrency: "CNY", quoteCurrency, rateMicro, source: "DEMO" },
        update: {},
      });
    }
    const existingCampaign = await tx.marketingCampaign.findFirst({
      where: { tenantId: tenant.id, name: "限时秒杀演示" },
    });
    if (!existingCampaign) {
      const flashProduct = await tx.product.findFirst({
        where: { tenantId: tenant.id, slug: "demo-digital-file" },
      });
      if (flashProduct) {
        await tx.marketingCampaign.create({
          data: {
            tenantId: tenant.id,
            productId: flashProduct.id,
            name: "限时秒杀演示",
            description: "演示数字文件限时秒杀",
            type: "FLASH_SALE",
            salePriceMinor: 990,
            stockLimit: 100,
            perUserLimit: 2,
            startsAt: new Date(Date.now() - 60 * 60 * 1000),
            endsAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
          },
        });
      }
    }
    const existingLottery = await tx.lottery.findFirst({
      where: { tenantId: tenant.id, name: "积分幸运抽奖" },
    });
    if (!existingLottery) {
      const lottery = await tx.lottery.create({
        data: {
          tenantId: tenant.id,
          name: "积分幸运抽奖",
          description: "每次消耗 10 积分，有机会获得 50 积分",
          pointsCost: 10,
          startsAt: new Date(Date.now() - 60 * 60 * 1000),
          endsAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        },
      });
      await tx.lotteryPrize.createMany({
        data: [
          { tenantId: tenant.id, lotteryId: lottery.id, name: "50 积分", type: "POINTS", points: 50, weight: 20 },
          { tenantId: tenant.id, lotteryId: lottery.id, name: "10 积分", type: "POINTS", points: 10, weight: 30 },
          { tenantId: tenant.id, lotteryId: lottery.id, name: "谢谢参与", type: "NONE", points: 0, weight: 50 },
        ],
      });
    }
    await tx.tenantBrand.upsert({
      where: { tenantId: tenant.id },
      update: { brandName: "LLX Store 演示店", primaryColor: "#1a73e8", accentColor: "#1a73e8", backgroundColor: "#ffffff", theme: "light", template: "simple", backgroundImageUrl: null, backgroundOverlay: 0 },
      create: {
        tenantId: tenant.id,
        brandName: "LLX Store 演示店",
        primaryColor: "#1a73e8",
        accentColor: "#1a73e8",
        backgroundColor: "#ffffff",
        senderName: "LLX Store",
        footerText: "LLX Store 开发演示环境",
        theme: "light",
        template: "simple",
        backgroundOverlay: 0,
      },
    });

    const centralSource = productBySku.get("DEMO-CARD-001");
    await tx.centralCatalogProduct.upsert({
      where: { ownerTenantId_sku: { ownerTenantId: tenant.id, sku: "CENTRAL-CARD-30D" } },
      update: {
        sourceProductId: centralSource?.id,
        name: "中央目录激活码 30 天",
        wholesaleMinor: 1200,
        suggestedMinor: 1990,
        stock: 100,
        active: true,
      },
      create: {
        ownerTenantId: tenant.id,
        sourceProductId: centralSource?.id,
        sku: "CENTRAL-CARD-30D",
        name: "中央目录激活码 30 天",
        description: "中央目录演示商品，分销商可选品并设置售价。",
        kind: "CARD_KEY",
        fulfillmentMode: "AUTO",
        wholesaleMinor: 1200,
        suggestedMinor: 1990,
        currency: "CNY",
        stock: 100,
        active: true,
      },
    });
  });

  const resellerTenant = await prisma.tenant.upsert({
    where: { slug: "demo-reseller" },
    update: { name: "演示分销店", mode: "RESELLER", status: "ACTIVE", parentTenantId: tenant.id },
    create: {
      slug: "demo-reseller",
      name: "演示分销店",
      mode: "RESELLER",
      status: "ACTIVE",
      parentTenantId: tenant.id,
      defaultCurrency: "CNY",
      timezone: "Asia/Shanghai",
    },
  });
  const whiteLabelTenant = await prisma.tenant.upsert({
    where: { slug: "demo-white-label" },
    update: { name: "演示白标店", mode: "WHITE_LABEL", status: "ACTIVE", parentTenantId: tenant.id },
    create: {
      slug: "demo-white-label",
      name: "演示白标店",
      mode: "WHITE_LABEL",
      status: "ACTIVE",
      parentTenantId: tenant.id,
      defaultCurrency: "CNY",
      timezone: "Asia/Shanghai",
    },
  });
  for (const childTenant of [resellerTenant, whiteLabelTenant]) {
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${childTenant.id}, true)`;
      await tx.tenantBrand.upsert({
        where: { tenantId: childTenant.id },
        update: { brandName: childTenant.name },
        create: {
          tenantId: childTenant.id,
          brandName: childTenant.name,
          primaryColor: childTenant.mode === "WHITE_LABEL" ? "#0ea5e9" : "#7c3aed",
          accentColor: "#22d3ee",
          backgroundColor: "#070b1a",
          senderName: childTenant.name,
          theme: "dark",
        },
      });
      await tx.tenantDomain.upsert({
        where: { hostname: `${childTenant.slug}.localhost` },
        update: {
          tenantId: childTenant.id, verified: true, verifiedAt: new Date(),
          domainType: "SYSTEM_SUBDOMAIN", domainStatus: "ACTIVE",
          verificationStatus: "VERIFIED", activatedAt: new Date(), isPrimary: true,
        },
        create: {
          tenantId: childTenant.id,
          hostname: `${childTenant.slug}.localhost`,
          verified: true,
          verifiedAt: new Date(),
          domainType: "SYSTEM_SUBDOMAIN",
          domainStatus: "ACTIVE",
          verificationStatus: "VERIFIED",
          activatedAt: new Date(),
          isPrimary: true,
        },
      });
    });
  }

  const adminEmail = process.env.PLATFORM_ADMIN_EMAIL?.trim().toLowerCase();
  const adminPassword = process.env.PLATFORM_ADMIN_PASSWORD;
  if (adminEmail || adminPassword) {
    if (!adminEmail || !adminPassword || adminPassword.length < 12) {
      throw new Error("PLATFORM_ADMIN_EMAIL 与至少 12 位的 PLATFORM_ADMIN_PASSWORD 必须同时提供");
    }

    const passwordHash = await argon2.hash(adminPassword, {
      type: argon2.argon2id,
      memoryCost: 19_456,
      timeCost: 2,
      parallelism: 1,
    });
    const adminUser = await prisma.user.upsert({
      where: { email: adminEmail },
      update: {
        passwordHash,
        displayName: "LLX Platform Admin",
        status: "ACTIVE",
        emailVerifiedAt: new Date(),
      },
      create: {
        email: adminEmail,
        passwordHash,
        displayName: "LLX Platform Admin",
        status: "ACTIVE",
        emailVerifiedAt: new Date(),
      },
    });

    await prisma.platformAdmin.upsert({
      where: { userId: adminUser.id },
      update: { role: "SUPER_ADMIN", status: "ACTIVE" },
      create: { userId: adminUser.id, role: "SUPER_ADMIN", status: "ACTIVE" },
    });

    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${tenant.id}, true)`;
      await tx.tenantCustomer.upsert({
        where: { tenantId_userId: { tenantId: tenant.id, userId: adminUser.id } },
        update: { displayName: adminUser.displayName, status: "ACTIVE" },
        create: {
          tenantId: tenant.id,
          userId: adminUser.id,
          displayName: adminUser.displayName,
          status: "ACTIVE",
        },
      });
      await tx.tenantMember.upsert({
        where: { tenantId_email: { tenantId: tenant.id, email: adminEmail } },
        update: {
          userId: adminUser.id,
          role: "OWNER",
          status: "ACTIVE",
          acceptedAt: new Date(),
        },
        create: {
          tenantId: tenant.id,
          userId: adminUser.id,
          email: adminEmail,
          role: "OWNER",
          status: "ACTIVE",
          acceptedAt: new Date(),
        },
      });
    });

    for (const childTenant of [resellerTenant, whiteLabelTenant]) {
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${childTenant.id}, true)`;
        await tx.tenantMember.upsert({
          where: { tenantId_email: { tenantId: childTenant.id, email: adminEmail } },
          update: { userId: adminUser.id, role: "OWNER", status: "ACTIVE", acceptedAt: new Date() },
          create: {
            tenantId: childTenant.id,
            userId: adminUser.id,
            email: adminEmail,
            role: "OWNER",
            status: "ACTIVE",
            acceptedAt: new Date(),
          },
        });
      });
    }

    console.log(`平台管理员已准备：${adminEmail}`);
  }

  // 商业模式套餐 seed 建议价（分）：basic 2900/29000、pro 6900/69000、
  // enterprise 19900/199000，priceStatus=PENDING_CONFIRMATION。
  // update 只同步名称/排序，绝不覆盖总部已确认/已改的价格与功能矩阵。
  const planSeeds = [
    { code: "basic", name: "基础版", description: "适合刚起步的单店经营（建议价，待总部确认）", monthlyPriceMinor: 2900, yearlyPriceMinor: 29000, sortOrder: 10,
      features: { maxProducts: 100, maxMembers: 3, maxChildStores: 0, customDomain: false, subStores: false, subtreeStats: false, removeBranding: false, apiAccess: false, prioritySupport: false } },
    { code: "pro", name: "专业版", description: "适合成长型店铺与小规模分店网络（建议价，待总部确认）", monthlyPriceMinor: 6900, yearlyPriceMinor: 69000, sortOrder: 20,
      features: { maxProducts: 2000, maxMembers: 20, maxChildStores: 20, customDomain: true, subStores: true, subtreeStats: true, removeBranding: true, apiAccess: false, prioritySupport: false } },
    { code: "enterprise", name: "企业版", description: "适合多层级分店网络与品牌连锁（建议价，待总部确认）", monthlyPriceMinor: 19900, yearlyPriceMinor: 199000, sortOrder: 30,
      features: { maxProducts: -1, maxMembers: -1, maxChildStores: -1, customDomain: true, subStores: true, subtreeStats: true, removeBranding: true, apiAccess: true, prioritySupport: true } },
  ];
  for (const plan of planSeeds) {
    await prisma.storePlan.upsert({
      where: { code: plan.code },
      update: { name: plan.name, sortOrder: plan.sortOrder },
      create: { ...plan, currency: "CNY", priceStatus: "PENDING_CONFIRMATION", active: true },
    });
  }

  console.log(`开发种子数据已准备：tenant=${tenant.slug}`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
