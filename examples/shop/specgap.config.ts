import type { SpecgapConfig } from "specgap";
import { discountGrid } from "./inputs/discount-grid.ts";

export default {
  targets: { include: ["src/**/*.ts"], exclude: ["src/**/*.test.ts"] },
  tests: { include: ["src/**/*.test.ts"] },
  // The resolver may quote these besides the target's own file and its call sites.
  resolve: { docs: ["README.md"] },
  // An opt-in preset: one question where two input sources show the same decision.
  presets: ["merge-across-sources"],
  inputs: [
    {
      id: "storefront",
      entry: { kind: "http", route: "GET /orders/1042/label", handler: () => import("./src/server.ts").then((m) => m.handler) },
      audience: "user",
      load: { jsonl: "inputs/storefront-requests.jsonl" },
    },
    {
      id: "cart-summary",
      entry: { kind: "function", file: "src/cart.ts", export: "summarizeCart" },
      audience: "user",
      load: { jsonl: "inputs/cart-summary.jsonl" },
    },
    {
      id: "discount-grid",
      entry: { kind: "function", file: "src/pricing.ts", export: "discountedCents" },
      audience: "internal",
      load: discountGrid,
    },
  ],
} satisfies SpecgapConfig;
