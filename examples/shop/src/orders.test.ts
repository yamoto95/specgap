import { describe, expect, it } from "vitest";
import { topSellers } from "./orders.ts";
import type { LineItem, Order } from "./types.ts";

let nextId = 1;
const order = (...items: LineItem[]): Order => ({
  id: nextId++,
  customer: { name: "Test Buyer", email: "buyer@example.com" },
  fulfillment: "ship",
  address: { line1: "1 Test Street", city: "Testville", postcode: "00000" },
  items,
});

const orders = [
  order({ sku: "STA-DOTS", qty: 5 }, { sku: "MUG-CLAY", qty: 1 }),
  order({ sku: "MUG-CLAY", qty: 1 }, { sku: "PRT-FERN", qty: 1 }),
  order({ sku: "MUG-CLAY", qty: 1 }, { sku: "STA-PENS", qty: 2 }),
  order({ sku: "PRT-FERN", qty: 3 }),
];

describe("topSellers", () => {
  it("ranks products by units sold, most first", () => {
    expect(topSellers(orders, 3)).toEqual([
      { sku: "STA-DOTS", name: "Dot Grid Notebook", sold: 5 },
      { sku: "PRT-FERN", name: "Botanical Fern Print", sold: 4 },
      { sku: "MUG-CLAY", name: "Clay Mug", sold: 3 },
    ]);
  });

  it("returns at most n products", () => {
    expect(topSellers(orders, 1).map((p) => p.sku)).toEqual(["STA-DOTS"]);
    expect(topSellers(orders, 10)).toHaveLength(4);
  });

  it("narrows to one category", () => {
    expect(topSellers(orders, 3, "stationery")).toEqual([
      { sku: "STA-DOTS", name: "Dot Grid Notebook", sold: 5 },
      { sku: "STA-PENS", name: "Fineliner Set", sold: 2 },
    ]);
  });

  it("returns an empty list when nothing sold", () => {
    expect(topSellers([], 3)).toEqual([]);
  });
});
