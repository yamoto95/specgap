import { describe, expect, it } from "vitest";
import { handler } from "./server.ts";

const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
  const init: RequestInit = { method };
  if (body !== undefined) init.body = JSON.stringify(body);
  const res = await handler(new Request(`http://shop.example.com${path}`, init));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};

describe("handler", () => {
  it("serves the label for an order", async () => {
    expect(await call("GET", "/orders/1042/label")).toEqual({
      status: 200,
      body: { orderId: 1042, label: "Chiara Vell\n88 Kiln Street\n30442 Wrenfield\nOrder #1042" },
    });
  });

  it("answers 404 for an unknown order", async () => {
    expect((await call("GET", "/orders/9999/label")).status).toBe(404);
  });

  it("lists the best seller", async () => {
    expect(await call("GET", "/top-sellers?n=1")).toEqual({
      status: 200,
      body: { items: [{ sku: "STA-DOTS", name: "Dot Grid Notebook", sold: 7 }] },
    });
  });

  it("summarizes a posted cart", async () => {
    const { status, body } = await call("POST", "/cart/summary", { items: [{ sku: "MUG-TALL", qty: 1 }, { sku: "STA-CLIP", qty: 2 }], promo: "TENOFF" });
    expect(status).toBe(200);
    expect(body.totalCents).toBe(3141);
    expect(body.headline).toBe("3 items · $31.41");
  });

  it("answers 500 with the error message when a cart names an unknown product", async () => {
    expect(await call("POST", "/cart/summary", { items: [{ sku: "MUG-GONE", qty: 1 }] })).toEqual({
      status: 500,
      body: { error: "Unknown product MUG-GONE" },
    });
  });

  it("answers 404 for an unknown route", async () => {
    expect((await call("GET", "/nope")).status).toBe(404);
  });
});
