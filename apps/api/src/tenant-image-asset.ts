import type { Prisma } from "@prisma/client";
import { badRequest } from "./errors.js";

/**
 * 品牌图片（Logo / 背景图 / 品牌管理 Logo）只能直接上传：
 * 接口只接受本店已完成校验（READY、PUBLIC、IMAGE）的存储资产 id，
 * 公开地址由服务端从资产派生，不接受客户填写的图片链接。
 * 他店资产、未完成资产与不存在统一按未完成处理，不泄露资产归属。
 */
export async function resolveTenantImageUrl(
  tx: Prisma.TransactionClient,
  tenantId: string,
  assetId: string,
): Promise<string> {
  const asset = await tx.storageAsset.findFirst({
    where: { id: assetId, tenantId },
    select: { status: true, kind: true, visibility: true, publicUrl: true },
  });
  if (
    !asset
    || asset.status !== "READY"
    || asset.kind !== "IMAGE"
    || asset.visibility !== "PUBLIC"
    || !asset.publicUrl
  ) {
    throw badRequest("品牌图片未上传完成，请重新上传后再保存");
  }
  return asset.publicUrl;
}
