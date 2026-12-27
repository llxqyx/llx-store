-- AlterTable
ALTER TABLE "TenantBrand" ADD COLUMN     "backgroundImageUrl" TEXT,
ADD COLUMN     "backgroundOverlay" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "customCss" TEXT,
ADD COLUMN     "template" TEXT NOT NULL DEFAULT 'simple',
ALTER COLUMN "theme" SET DEFAULT 'light';

