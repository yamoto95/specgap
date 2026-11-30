import { summarizeCart } from "./cart.ts";
import { format } from "./format.ts";
import { topSellers } from "./orders.ts";
import { findOrder, orders } from "./store.ts";
import type { Cart, Category } from "./types.ts";

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export async function handler(req: Request): Promise<Response> {
  try {
    const url = new URL(req.url);
    const label = /^\/orders\/(\d+)\/label$/.exec(url.pathname);
    if (req.method === "GET" && label) {
      const order = findOrder(Number(label[1]));
      if (!order) return json(404, { error: "order not found" });
      return json(200, { orderId: order.id, label: format.label(order) });
    }
    if (req.method === "GET" && url.pathname === "/top-sellers") {
      const n = Number(url.searchParams.get("n") ?? 3);
      const category = (url.searchParams.get("category") ?? undefined) as Category | undefined;
      return json(200, { items: topSellers(orders, n, category) });
    }
    if (req.method === "POST" && url.pathname === "/cart/summary") {
      return json(200, summarizeCart((await req.json()) as Cart));
    }
    return json(404, { error: "not found" });
  } catch (e) {
    return json(500, { error: (e as Error).message });
  }
}
