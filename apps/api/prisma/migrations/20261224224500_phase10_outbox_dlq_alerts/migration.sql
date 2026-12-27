-- CreateEnum
CREATE TYPE "JobAlertSeverity" AS ENUM ('INFO', 'WARNING', 'ERROR', 'CRITICAL');

-- CreateEnum
CREATE TYPE "JobAlertStatus" AS ENUM ('OPEN', 'ACKNOWLEDGED', 'RESOLVED');

-- AlterEnum
ALTER TYPE "OutboxStatus" ADD VALUE 'DEAD_LETTER';

-- AlterTable
ALTER TABLE "OutboxEvent" ADD COLUMN     "claimedAt" TIMESTAMP(3),
ADD COLUMN     "lockedBy" TEXT;

-- CreateTable
CREATE TABLE "JobDeadLetter" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT,
    "queueName" TEXT NOT NULL,
    "jobName" TEXT NOT NULL,
    "jobId" TEXT,
    "outboxEventId" TEXT,
    "payload" JSONB,
    "error" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "resolvedAt" TIMESTAMP(3),

    CONSTRAINT "JobDeadLetter_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "JobAlert" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT,
    "severity" "JobAlertSeverity" NOT NULL DEFAULT 'ERROR',
    "status" "JobAlertStatus" NOT NULL DEFAULT 'OPEN',
    "source" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "detail" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "acknowledgedAt" TIMESTAMP(3),
    "resolvedAt" TIMESTAMP(3),

    CONSTRAINT "JobAlert_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "JobDeadLetter_tenantId_status_createdAt_idx" ON "JobDeadLetter"("tenantId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "JobDeadLetter_queueName_jobName_status_idx" ON "JobDeadLetter"("queueName", "jobName", "status");

-- CreateIndex
CREATE INDEX "JobDeadLetter_outboxEventId_idx" ON "JobDeadLetter"("outboxEventId");

-- CreateIndex
CREATE INDEX "JobAlert_tenantId_status_severity_createdAt_idx" ON "JobAlert"("tenantId", "status", "severity", "createdAt");

-- CreateIndex
CREATE INDEX "JobAlert_source_status_createdAt_idx" ON "JobAlert"("source", "status", "createdAt");

-- AddForeignKey
ALTER TABLE "JobDeadLetter" ADD CONSTRAINT "JobDeadLetter_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "JobAlert" ADD CONSTRAINT "JobAlert_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

