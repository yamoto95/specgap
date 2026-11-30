import { products } from "../src/catalog.ts";
import { PROMOS } from "../src/pricing.ts";

/** Every catalog price under every live promo code. */
export function* discountGrid() {
  for (const product of products) {
    for (const [code, percent] of Object.entries(PROMOS)) {
      yield { args: [product.priceCents, percent], labels: [product.sku, code], tier: "synthetic" as const };
    }
  }
}
