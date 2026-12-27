export function bargainAmount(currentMinor: number, floorMinor: number): number {
  const remaining = Math.max(currentMinor - floorMinor, 0);
  if (remaining === 0) return 0;
  const percent = 0.05 + Math.random() * 0.15;
  return Math.min(remaining, Math.max(1, Math.floor(remaining * percent)));
}

export function pickWeightedPrize<T extends { weight: number }>(prizes: T[]): T | null {
  const total = prizes.reduce((sum, prize) => sum + Math.max(prize.weight, 0), 0);
  if (total <= 0) return null;
  let cursor = Math.random() * total;
  for (const prize of prizes) {
    cursor -= Math.max(prize.weight, 0);
    if (cursor <= 0) return prize;
  }
  return prizes[prizes.length - 1] ?? null;
}
