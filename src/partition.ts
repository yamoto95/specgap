import type { Partition, VariantLabel } from "./types.ts";

/** A partition's text form: classes joined by " | ", members by ",". Equal partitions have equal keys. */
export const partitionKey = (p: Partition): string => p.map((c) => c.join(",")).join(" | ");

/** Variants grouped by equal value, classes ordered by their first member in `variants` order. */
export function partitionOf(variants: readonly VariantLabel[], valueOf: (v: VariantLabel) => string): Partition {
  const classes = new Map<string, VariantLabel[]>();
  for (const v of variants) {
    const k = valueOf(v);
    const c = classes.get(k);
    if (c) c.push(v);
    else classes.set(k, [v]);
  }
  return [...classes.values()];
}

/** Every class of p sits inside one class of q, and p is not q. */
export function refines(p: Partition, q: Partition): boolean {
  if (partitionKey(p) === partitionKey(q)) return false;
  const qs = q.map((c) => new Set(c));
  return p.every((c) => qs.some((d) => c.every((v) => d.has(v))));
}
