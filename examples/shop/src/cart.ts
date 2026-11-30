import { productBySku } from "./catalog.ts";
import { format } from "./format.ts";
import { PROMOS, discountedCents } from "./pricing.ts";
import type { Cart } from "./types.ts";

export interface CartLine {
  sku: string;
  name: string;
  qty: number;
  unitCents: number;
  lineCents: number;
}

export interface CartSummary {
  lines: CartLine[];
  itemCount: number;
  subtotalCents: number;
  promo: { code: string; percent: number } | null;
  discountCents: number;
  totalCents: number;
  headline: string;
}

/** The summary at the top of the cart page: lines, totals after the promo code, and a one-line headline. */
export function summarizeCart(cart: Cart): CartSummary {
  const lines = cart.items.map(({ sku, qty }) => {
    const product = productBySku(sku);
    return { sku, name: product.name, qty, unitCents: product.priceCents, lineCents: product.priceCents * qty };
  });
  const itemCount = lines.reduce((n, line) => n + line.qty, 0);
  const subtotalCents = lines.reduce((sum, line) => sum + line.lineCents, 0);
  const percent = cart.promo === undefined ? undefined : PROMOS[cart.promo];
  const promo = cart.promo !== undefined && percent !== undefined ? { code: cart.promo, percent } : null;
  const totalCents = promo ? discountedCents(subtotalCents, promo.percent) : subtotalCents;
  return {
    lines,
    itemCount,
    subtotalCents,
    promo,
    discountCents: subtotalCents - totalCents,
    totalCents,
    headline: `${itemCount} ${itemCount === 1 ? "item" : "items"} · ${format.price(totalCents)}`,
  };
}
