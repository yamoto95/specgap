import { readFileSync } from "node:fs";
import type { Order } from "./types.ts";

export const orders: Order[] = JSON.parse(readFileSync(new URL("../data/orders.json", import.meta.url), "utf8"));

export const findOrder = (id: number): Order | undefined => orders.find((o) => o.id === id);
