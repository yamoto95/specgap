/** Promo codes that are live in the shop, with their percent off. */
export const PROMOS: Record<string, number> = {
  WELCOME15: 15,
  TENOFF: 10,
};

/** The price after a percent discount, in whole cents. */
export const discountedCents = (cents: number, percent: number): number => {
  const kept = 100 - percent;
  return Math.round((cents * kept) / 100);
};
