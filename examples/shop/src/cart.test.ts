import { describe, expect, it } from "vitest";
import { summarizeCart } from "./cart.ts";

describe("summarizeCart", () => {
  it("prices each line and applies the promo code to the subtotal", () => {
    const summary = summarizeCart({
      items: [
        { sku: "MUG-TALL", qty: 1 },
        { sku: "STA-CLIP", qty: 2 },
      ],
      promo: "TENOFF",
    });
    expect(summary.lines).toEqual([
      { sku: "MUG-TALL", name: "Tall Latte Mug", qty: 1, unitCents: 2190, lineCents: 2190 },
      { sku: "STA-CLIP", name: "Brass Clip Trio", qty: 2, unitCents: 650, lineCents: 1300 },
    ]);
    expect(summary.subtotalCents).toBe(3490);
    expect(summary.promo).toEqual({ code: "TENOFF", percent: 10 });
    expect(summary.discountCents).toBe(349);
    expect(summary.totalCents).toBe(3141);
  });

  it("counts units, not lines, in the headline", () => {
    const summary = summarizeCart({
      items: [
        { sku: "MUG-TALL", qty: 1 },
        { sku: "STA-CLIP", qty: 2 },
      ],
      promo: "TENOFF",
    });
    expect(summary.itemCount).toBe(3);
    expect(summary.headline).toBe("3 items · $31.41");
  });

  it("uses the singular for one item", () => {
    expect(summarizeCart({ items: [{ sku: "STA-DOTS", qty: 1 }] }).headline).toBe("1 item · $12.95");
  });

  it("ignores a promo code the shop does not know", () => {
    const summary = summarizeCart({ items: [{ sku: "PRT-FERN", qty: 1 }], promo: "NOPE" });
    expect(summary.promo).toBeNull();
    expect(summary.discountCents).toBe(0);
    expect(summary.totalCents).toBe(3200);
  });

  it("rejects an unknown product", () => {
    expect(() => summarizeCart({ items: [{ sku: "MUG-GONE", qty: 1 }] })).toThrow(/MUG-GONE/);
  });
});
