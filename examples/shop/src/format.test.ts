import { describe, expect, it } from "vitest";
import { format } from "./format.ts";

describe("format.price", () => {
  it("formats cents as dollars", () => {
    expect(format.price(1295)).toBe("$12.95");
    expect(format.price(40000)).toBe("$400.00");
    expect(format.price(0)).toBe("$0.00");
  });
});

describe("format.label", () => {
  it("prints name, street, postcode and city, and the order number", () => {
    const label = format.label({
      id: 7,
      customer: { name: "Rosa Lindqvist", email: "rosa@example.com" },
      fulfillment: "ship",
      address: { line1: "12 Elm Street", city: "Springdale", postcode: "10115" },
      items: [{ sku: "STA-DOTS", qty: 1 }],
    });
    expect(label).toBe("Rosa Lindqvist\n12 Elm Street\n10115 Springdale\nOrder #7");
  });
});
