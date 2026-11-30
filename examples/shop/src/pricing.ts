/** Promo codes that are live in the shop, with their percent off. */
export const PROMOS: Record<string, number> = {
  WELCOME15: 15,
  TENOFF: 10,
};

/** The price after a percent discount, in whole cents. */
export const discountedCents = (cents: number, percent: number): number => Math.round((cents * (100 - percent)) / 100);
