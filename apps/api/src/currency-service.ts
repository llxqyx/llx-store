export const supportedLocales = ["zh-CN", "en-US", "ja-JP", "ko-KR"] as const;
export const supportedCurrencies = ["CNY", "USD", "EUR", "JPY", "HKD"] as const;

export function convertMinor(amountMinor: number, rateMicro: number): number {
  return Math.round((amountMinor * rateMicro) / 1_000_000);
}

export function rateToMicro(rate: number): number {
  return Math.round(rate * 1_000_000);
}
