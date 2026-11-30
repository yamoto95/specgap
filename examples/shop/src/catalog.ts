import type { Product } from "./types.ts";

export const products: Product[] = [
  { sku: "MUG-CLAY", name: "Clay Mug", category: "mugs", priceCents: 1895 },
  { sku: "MUG-ENAM", name: "Enamel Camp Mug", category: "mugs", priceCents: 1450 },
  { sku: "MUG-TALL", name: "Tall Latte Mug", category: "mugs", priceCents: 2190 },
  { sku: "MUG-ESPR", name: "Espresso Cup Pair", category: "mugs", priceCents: 2475 },
  { sku: "PRT-FERN", name: "Botanical Fern Print", category: "prints", priceCents: 3200 },
  { sku: "PRT-TIDE", name: "Tide Chart Print", category: "prints", priceCents: 2850 },
  { sku: "PRT-MOTH", name: "Moth Study Print", category: "prints", priceCents: 2850 },
  { sku: "PRT-CITY", name: "City Grid Poster", category: "prints", priceCents: 4100 },
  { sku: "STA-DOTS", name: "Dot Grid Notebook", category: "stationery", priceCents: 1295 },
  { sku: "STA-PENS", name: "Fineliner Set", category: "stationery", priceCents: 995 },
  { sku: "STA-CLIP", name: "Brass Clip Trio", category: "stationery", priceCents: 650 },
  { sku: "STA-WASH", name: "Washi Tape Bundle", category: "stationery", priceCents: 875 },
];

export function productBySku(sku: string): Product {
  const product = products.find((p) => p.sku === sku);
  if (!product) throw new Error(`Unknown product ${sku}`);
  return product;
}
