-- CreateEnum
CREATE TYPE "SupportTicketStatus" AS ENUM ('OPEN', 'WAITING_CUSTOMER', 'WAITING_SUPPORT', 'RESOLVED', 'CLOSED');

-- CreateEnum
CREATE TYPE "SupportTicketPriority" AS ENUM ('LOW', 'NORMAL', 'HIGH', 'URGENT');

-- CreateEnum
CREATE TYPE "AfterSalesType" AS ENUM ('REFUND_ONLY', 'RETURN_REFUND', 'EXCHANGE', 'RESEND', 'REPAIR', 'OTHER');

-- CreateEnum
CREATE TYPE "AfterSalesStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'WAITING_RETURN', 'PROCESSING', 'COMPLETED', 'CANCELLED');

-- CreateTable
CREATE TABLE "SupportTicket" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "tenantCustomerId" TEXT,
    "userId" TEXT NOT NULL,
    "orderId" TEXT,
    "subject" TEXT NOT NULL,
    "category" TEXT NOT NULL DEFAULT 'GENERAL',
    "priority" "SupportTicketPriority" NOT NULL DEFAULT 'NORMAL',
    "status" "SupportTicketStatus" NOT NULL DEFAULT 'OPEN',
    "assignedUserId" TEXT,
    "lastMessageAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SupportTicket_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupportTicketMessage" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "ticketId" TEXT NOT NULL,
    "senderUserId" TEXT NOT NULL,
    "senderType" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "internalNote" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupportTicketMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AfterSalesRequest" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "tenantCustomerId" TEXT,
    "userId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "orderItemId" TEXT,
    "ticketId" TEXT,
    "type" "AfterSalesType" NOT NULL,
    "status" "AfterSalesStatus" NOT NULL DEFAULT 'PENDING',
    "reason" TEXT NOT NULL,
    "description" TEXT,
    "requestedAmountMinor" INTEGER,
    "approvedAmountMinor" INTEGER,
    "currency" VARCHAR(3) NOT NULL DEFAULT 'CNY',
    "returnCarrier" TEXT,
    "returnTrackingNumber" TEXT,
    "adminNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AfterSalesRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SupportTicket_tenantId_status_priority_lastMessageAt_idx" ON "SupportTicket"("tenantId", "status", "priority", "lastMessageAt");

-- CreateIndex
CREATE INDEX "SupportTicket_tenantId_userId_createdAt_idx" ON "SupportTicket"("tenantId", "userId", "createdAt");

-- CreateIndex
CREATE INDEX "SupportTicket_tenantId_orderId_idx" ON "SupportTicket"("tenantId", "orderId");

-- CreateIndex
CREATE UNIQUE INDEX "SupportTicket_tenantId_id_key" ON "SupportTicket"("tenantId", "id");

-- CreateIndex
CREATE INDEX "SupportTicketMessage_tenantId_ticketId_createdAt_idx" ON "SupportTicketMessage"("tenantId", "ticketId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "SupportTicketMessage_tenantId_id_key" ON "SupportTicketMessage"("tenantId", "id");

-- CreateIndex
CREATE INDEX "AfterSalesRequest_tenantId_status_createdAt_idx" ON "AfterSalesRequest"("tenantId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "AfterSalesRequest_tenantId_userId_createdAt_idx" ON "AfterSalesRequest"("tenantId", "userId", "createdAt");

-- CreateIndex
CREATE INDEX "AfterSalesRequest_tenantId_orderId_idx" ON "AfterSalesRequest"("tenantId", "orderId");

-- CreateIndex
CREATE UNIQUE INDEX "AfterSalesRequest_tenantId_id_key" ON "AfterSalesRequest"("tenantId", "id");

-- AddForeignKey
ALTER TABLE "SupportTicket" ADD CONSTRAINT "SupportTicket_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportTicket" ADD CONSTRAINT "SupportTicket_tenantId_tenantCustomerId_fkey" FOREIGN KEY ("tenantId", "tenantCustomerId") REFERENCES "TenantCustomer"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportTicket" ADD CONSTRAINT "SupportTicket_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportTicket" ADD CONSTRAINT "SupportTicket_tenantId_orderId_fkey" FOREIGN KEY ("tenantId", "orderId") REFERENCES "Order"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportTicketMessage" ADD CONSTRAINT "SupportTicketMessage_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportTicketMessage" ADD CONSTRAINT "SupportTicketMessage_tenantId_ticketId_fkey" FOREIGN KEY ("tenantId", "ticketId") REFERENCES "SupportTicket"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AfterSalesRequest" ADD CONSTRAINT "AfterSalesRequest_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AfterSalesRequest" ADD CONSTRAINT "AfterSalesRequest_tenantId_tenantCustomerId_fkey" FOREIGN KEY ("tenantId", "tenantCustomerId") REFERENCES "TenantCustomer"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AfterSalesRequest" ADD CONSTRAINT "AfterSalesRequest_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AfterSalesRequest" ADD CONSTRAINT "AfterSalesRequest_tenantId_orderId_fkey" FOREIGN KEY ("tenantId", "orderId") REFERENCES "Order"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;


ALTER TABLE "SupportTicket" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SupportTicket" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "SupportTicket" USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), '')) WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));
ALTER TABLE "SupportTicketMessage" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SupportTicketMessage" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "SupportTicketMessage" USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), '')) WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));
ALTER TABLE "AfterSalesRequest" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AfterSalesRequest" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "AfterSalesRequest" USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), '')) WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));
