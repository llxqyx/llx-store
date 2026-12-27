-- CreateEnum
CREATE TYPE "GroupBuyStatus" AS ENUM ('OPEN', 'SUCCEEDED', 'FAILED', 'EXPIRED');

-- CreateTable
CREATE TABLE "GroupBuy" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "leaderUserId" TEXT NOT NULL,
    "groupPriceMinor" INTEGER NOT NULL,
    "requiredCount" INTEGER NOT NULL,
    "joinedCount" INTEGER NOT NULL DEFAULT 1,
    "status" "GroupBuyStatus" NOT NULL DEFAULT 'OPEN',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GroupBuy_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GroupBuyMember" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "groupBuyId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GroupBuyMember_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Bargain" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "originalMinor" INTEGER NOT NULL,
    "floorMinor" INTEGER NOT NULL,
    "currentMinor" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Bargain_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BargainHelp" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "bargainId" TEXT NOT NULL,
    "helperUserId" TEXT NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BargainHelp_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Lottery" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "pointsCost" INTEGER NOT NULL DEFAULT 10,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Lottery_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LotteryPrize" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "lotteryId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "points" INTEGER NOT NULL DEFAULT 0,
    "weight" INTEGER NOT NULL DEFAULT 1,
    "stock" INTEGER,
    "wonCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LotteryPrize_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LotteryDraw" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "lotteryId" TEXT NOT NULL,
    "prizeId" TEXT,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LotteryDraw_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "GroupBuy_tenantId_status_expiresAt_idx" ON "GroupBuy"("tenantId", "status", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "GroupBuy_tenantId_id_key" ON "GroupBuy"("tenantId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "GroupBuyMember_tenantId_groupBuyId_userId_key" ON "GroupBuyMember"("tenantId", "groupBuyId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "GroupBuyMember_tenantId_id_key" ON "GroupBuyMember"("tenantId", "id");

-- CreateIndex
CREATE INDEX "Bargain_tenantId_userId_status_idx" ON "Bargain"("tenantId", "userId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "Bargain_tenantId_id_key" ON "Bargain"("tenantId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "BargainHelp_tenantId_bargainId_helperUserId_key" ON "BargainHelp"("tenantId", "bargainId", "helperUserId");

-- CreateIndex
CREATE UNIQUE INDEX "BargainHelp_tenantId_id_key" ON "BargainHelp"("tenantId", "id");

-- CreateIndex
CREATE INDEX "Lottery_tenantId_active_endsAt_idx" ON "Lottery"("tenantId", "active", "endsAt");

-- CreateIndex
CREATE UNIQUE INDEX "Lottery_tenantId_id_key" ON "Lottery"("tenantId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "LotteryPrize_tenantId_id_key" ON "LotteryPrize"("tenantId", "id");

-- CreateIndex
CREATE INDEX "LotteryDraw_tenantId_userId_createdAt_idx" ON "LotteryDraw"("tenantId", "userId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "LotteryDraw_tenantId_id_key" ON "LotteryDraw"("tenantId", "id");

-- AddForeignKey
ALTER TABLE "GroupBuy" ADD CONSTRAINT "GroupBuy_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GroupBuy" ADD CONSTRAINT "GroupBuy_tenantId_productId_fkey" FOREIGN KEY ("tenantId", "productId") REFERENCES "Product"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GroupBuy" ADD CONSTRAINT "GroupBuy_leaderUserId_fkey" FOREIGN KEY ("leaderUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GroupBuyMember" ADD CONSTRAINT "GroupBuyMember_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GroupBuyMember" ADD CONSTRAINT "GroupBuyMember_tenantId_groupBuyId_fkey" FOREIGN KEY ("tenantId", "groupBuyId") REFERENCES "GroupBuy"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GroupBuyMember" ADD CONSTRAINT "GroupBuyMember_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Bargain" ADD CONSTRAINT "Bargain_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Bargain" ADD CONSTRAINT "Bargain_tenantId_productId_fkey" FOREIGN KEY ("tenantId", "productId") REFERENCES "Product"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Bargain" ADD CONSTRAINT "Bargain_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BargainHelp" ADD CONSTRAINT "BargainHelp_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BargainHelp" ADD CONSTRAINT "BargainHelp_tenantId_bargainId_fkey" FOREIGN KEY ("tenantId", "bargainId") REFERENCES "Bargain"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BargainHelp" ADD CONSTRAINT "BargainHelp_helperUserId_fkey" FOREIGN KEY ("helperUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Lottery" ADD CONSTRAINT "Lottery_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LotteryPrize" ADD CONSTRAINT "LotteryPrize_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LotteryPrize" ADD CONSTRAINT "LotteryPrize_tenantId_lotteryId_fkey" FOREIGN KEY ("tenantId", "lotteryId") REFERENCES "Lottery"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LotteryDraw" ADD CONSTRAINT "LotteryDraw_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LotteryDraw" ADD CONSTRAINT "LotteryDraw_tenantId_lotteryId_fkey" FOREIGN KEY ("tenantId", "lotteryId") REFERENCES "Lottery"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LotteryDraw" ADD CONSTRAINT "LotteryDraw_tenantId_prizeId_fkey" FOREIGN KEY ("tenantId", "prizeId") REFERENCES "LotteryPrize"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LotteryDraw" ADD CONSTRAINT "LotteryDraw_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


ALTER TABLE "GroupBuy" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "GroupBuy" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "GroupBuy" USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), '')) WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));

ALTER TABLE "GroupBuyMember" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "GroupBuyMember" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "GroupBuyMember" USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), '')) WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));

ALTER TABLE "Bargain" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Bargain" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "Bargain" USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), '')) WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));

ALTER TABLE "BargainHelp" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "BargainHelp" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "BargainHelp" USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), '')) WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));

ALTER TABLE "Lottery" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Lottery" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "Lottery" USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), '')) WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));

ALTER TABLE "LotteryPrize" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "LotteryPrize" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "LotteryPrize" USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), '')) WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));

ALTER TABLE "LotteryDraw" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "LotteryDraw" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "LotteryDraw" USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), '')) WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));
