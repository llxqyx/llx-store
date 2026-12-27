import type { ShippingRule, TenantCommerceSettings } from "@prisma/client";

export interface ShippingAddressLike {
  country?: string;
  province?: string;
  city?: string;
}

export interface CommercePricing {
  shippingMinor: number;
  taxMinor: number;
  shippingRuleName: string | null;
  taxRateBps: number;
  pricesIncludeTax: boolean;
  totalMinor: number;
}

export function calculateCommercePricing(input: {
  subtotalMinor: number;
  discountMinor: number;
  physicalWeightGrams: number;
  hasPhysical: boolean;
  address?: ShippingAddressLike;
  settings: TenantCommerceSettings | null;
  rules: ShippingRule[];
}): CommercePricing {
  const settings = input.settings;
  const merchandiseMinor = Math.max(input.subtotalMinor - input.discountMinor, 0);
  let shippingMinor = 0;
  let shippingRuleName: string | null = null;

  if (input.hasPhysical && (settings?.shippingEnabled ?? true)) {
    const rule = [...input.rules]
      .filter((candidate) => candidate.active)
      .filter(
        (candidate) =>
          (!candidate.country || candidate.country === input.address?.country) &&
          (!candidate.province || candidate.province === input.address?.province),
      )
      .sort((a, b) => {
        const specificity =
          Number(Boolean(b.province)) * 2 + Number(Boolean(b.country)) -
          (Number(Boolean(a.province)) * 2 + Number(Boolean(a.country)));
        return specificity || b.priority - a.priority;
      })[0];
    const baseMinor = rule?.baseMinor ?? settings?.defaultShippingMinor ?? 800;
    const freeThreshold = rule?.freeThresholdMinor ?? settings?.freeShippingThresholdMinor ?? 9900;
    const perKgMinor = rule?.perKgMinor ?? settings?.shippingPerKgMinor ?? 200;
    shippingRuleName = rule?.name ?? "默认运费";
    if (freeThreshold === null || merchandiseMinor < freeThreshold) {
      const extraKg = Math.max(Math.ceil((input.physicalWeightGrams - 1000) / 1000), 0);
      shippingMinor = baseMinor + extraKg * perKgMinor;
      const remoteProvinces = Array.isArray(settings?.remoteProvinces)
        ? (settings.remoteProvinces as string[])
        : [];
      if (input.address?.province && remoteProvinces.includes(input.address.province)) {
        shippingMinor += settings?.remoteSurchargeMinor ?? 1500;
        shippingRuleName = `${shippingRuleName}（偏远地区）`;
      }
    } else {
      shippingRuleName = `${shippingRuleName}（满额包邮）`;
    }
  }

  const taxEnabled = settings?.taxEnabled ?? false;
  const taxRateBps = taxEnabled ? settings?.taxRateBps ?? 600 : 0;
  const pricesIncludeTax = settings?.pricesIncludeTax ?? true;
  const taxableMinor =
    merchandiseMinor + ((settings?.taxOnShipping ?? true) ? shippingMinor : 0);
  const taxMinor = !taxEnabled
    ? 0
    : pricesIncludeTax
      ? Math.round((taxableMinor * taxRateBps) / (10000 + taxRateBps))
      : Math.round((taxableMinor * taxRateBps) / 10000);
  const totalMinor =
    merchandiseMinor + shippingMinor + (taxEnabled && !pricesIncludeTax ? taxMinor : 0);

  return {
    shippingMinor,
    taxMinor,
    shippingRuleName,
    taxRateBps,
    pricesIncludeTax,
    totalMinor: Math.max(totalMinor, 0),
  };
}
