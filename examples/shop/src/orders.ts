import { productBySku } from "./catalog.ts";
import type { Category, Order } from "./types.ts";

export interface TopSeller {
  sku: string;
  name: string;
  sold: number;
}

/** The best-selling products by units sold, most first. `category` narrows the list to one category. */
export const topSellers = (orders: Order[], n: number, category?: Category): TopSeller[] => {
  const sold = new Map<string, number>();
  for (const order of orders) {
    for (const { sku, qty } of order.items) {
      if (category && productBySku(sku).category !== category) continue;
      sold.set(sku, (sold.get(sku) ?? 0) + qty);
    }
  }
  return [...sold]
    .map(([sku, units]) => ({ sku, name: productBySku(sku).name, sold: units }))
    .sort((a, b) => b.sold - a.sold)
    .slice(0, n);
};
