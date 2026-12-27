import type { MarketingCampaign } from "@prisma/client";

export function campaignDiscount(
  campaign: Pick<
    MarketingCampaign,
    "type" | "discountPercent" | "discountMinor" | "thresholdMinor" | "salePriceMinor"
  >,
  subtotalMinor: number,
  productSubtotalMinor: number,
  productUnitPriceMinor: number,
  quantity: number,
): number {
  if (campaign.type === "FLASH_SALE") {
    if (campaign.salePriceMinor === null) return 0;
    return Math.max(productUnitPriceMinor - campaign.salePriceMinor, 0) * quantity;
  }
  if (campaign.type === "PERCENT_OFF") {
    const base = productSubtotalMinor || subtotalMinor;
    return Math.floor((base * campaign.discountPercent) / 100);
  }
  if (subtotalMinor < campaign.thresholdMinor) return 0;
  return Math.min(campaign.discountMinor, subtotalMinor);
}

export function isCampaignActive(
  campaign: Pick<MarketingCampaign, "active" | "startsAt" | "endsAt" | "stockLimit" | "soldCount">,
  now = new Date(),
): boolean {
  return (
    campaign.active &&
    campaign.startsAt <= now &&
    campaign.endsAt > now &&
    (campaign.stockLimit === null || campaign.soldCount < campaign.stockLimit)
  );
}
