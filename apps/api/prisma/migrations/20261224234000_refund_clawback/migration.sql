-- CreateTable
CREATE TABLE "RefundClawback" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "refundId" TEXT NOT NULL,
    "refundRatioBps" INTEGER NOT NULL,
    "fullyRefunded" BOOLEAN NOT NULL,
    "revokedCardKeys" INTEGER NOT NULL DEFAULT 0,
    "revokedDeliveries" INTEGER NOT NULL DEFAULT 0,
    "revokedMemberships" INTEGER NOT NULL DEFAULT 0,
    "shortenedMembershipDays" INTEGER NOT NULL DEFAULT 0,
    "reversedCommissionMinor" INTEGER NOT NULL DEFAULT 0,
    "detail" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RefundClawback_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "RefundClawback_refundId_key" ON "RefundClawback"("refundId");

-- CreateIndex
CREATE INDEX "RefundClawback_tenantId_orderId_createdAt_idx" ON "RefundClawback"("tenantId", "orderId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "RefundClawback_tenantId_id_key" ON "RefundClawback"("tenantId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "RefundClawback_tenantId_refundId_key" ON "RefundClawback"("tenantId", "refundId");

-- AddForeignKey
ALTER TABLE "RefundClawback" ADD CONSTRAINT "RefundClawback_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RefundClawback" ADD CONSTRAINT "RefundClawback_tenantId_orderId_fkey" FOREIGN KEY ("tenantId", "orderId") REFERENCES "Order"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RefundClawback" ADD CONSTRAINT "RefundClawback_tenantId_refundId_fkey" FOREIGN KEY ("tenantId", "refundId") REFERENCES "Refund"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;


ALTER TABLE "RefundClawback" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "RefundClawback" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "RefundClawback" USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), '')) WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));
