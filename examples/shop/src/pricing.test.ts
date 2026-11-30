import { describe, expect, it } from "vitest";
import { discountedCents } from "./pricing.ts";

describe("discountedCents", () => {
  it("takes the percent off", () => {
    expect(discountedCents(2000, 10)).toBe(1800);
    expect(discountedCents(4000, 15)).toBe(3400);
  });

  it("returns whole cents, rounded to the nearest cent", () => {
    expect(discountedCents(1999, 15)).toBe(1699);
    expect(discountedCents(1999, 25)).toBe(1499);
  });

  it("leaves the price alone at 0% and gives it away at 100%", () => {
    expect(discountedCents(1295, 0)).toBe(1295);
    expect(discountedCents(1295, 100)).toBe(0);
  });
});
