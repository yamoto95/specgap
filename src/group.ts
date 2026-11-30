import { cpCompare, sortStrings, tupleCompare } from "./codec.ts";
import { partitionKey, refines } from "./partition.ts";
import type { AltId, Group, GroupStatus, InputId, Partition, RuledRecord, SignatureGroup, SourceId, Tier } from "./types.ts";

// Records -> signature groups -> groups, the units that become questions.

const pad = (n: number) => String(n).padStart(2, "0");

/** The fields that make records one signature group, in sort order. */
export const signatureKey = (r: RuledRecord): string[] => [r.function, r.target, r.source, r.channel, r.outputPath, r.diffKind, partitionKey(r.partition)];

export function signatureGroups(records: readonly RuledRecord[], prefix: string): SignatureGroup[] {
  const byKey = new Map<string, { key: string[]; recs: RuledRecord[] }>();
  for (const r of records) {
    const key = signatureKey(r);
    const k = key.join("\u0000");
    const g = byKey.get(k);
    if (g) g.recs.push(r);
    else byKey.set(k, { key, recs: [r] });
  }
  return [...byKey.values()]
    .sort((a, b) => tupleCompare(a.key, b.key))
    .map(({ recs }, n): SignatureGroup => {
      const r0 = recs[0]!;
      const tier = new Map<InputId, Tier>();
      for (const r of recs) if (!tier.has(r.input)) tier.set(r.input, r.tier);
      const actions: Record<string, number> = {};
      for (const r of recs) {
        const a = `${r.action}:${r.rule ?? "-"}`;
        actions[a] = (actions[a] ?? 0) + 1;
      }
      const acts = Object.keys(actions);
      const status: GroupStatus =
        acts.length && acts.every((a) => a.startsWith("ignore"))
          ? "ignored"
          : acts.some((a) => a.startsWith("escalate"))
            ? "escalated"
            : acts.every((a) => a.startsWith("ask"))
              ? "asked"
              : "mixed";
      const tiers = [...tier.values()];
      return {
        id: `${prefix}${pad(n + 1)}`,
        target: r0.target,
        function: r0.function,
        source: r0.source,
        channel: r0.channel,
        outputPath: r0.outputPath,
        diffKind: r0.diffKind,
        partition: r0.partition,
        records: recs.length,
        inputs: sortStrings(tier.keys()),
        real: tiers.filter((t) => t === "real").length,
        test: tiers.filter((t) => t === "test").length,
        alts: sortStrings(new Set(recs.map((r) => r.alt))),
        actions,
        status,
      };
    });
}

/**
 * Joins signature groups of one target when they share a partition, or when one partition refines the
 * other at the same outputPath. Without mergeAcrossSources, only groups of the same source join.
 */
export function groups(sigs: readonly SignatureGroup[], tierOf: ReadonlyMap<InputId, Tier>, mergeAcrossSources: boolean, prefix: string): Group[] {
  const parent = sigs.map((_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]!]!;
      x = parent[x]!;
    }
    return x;
  };
  const keys = sigs.map((s) => partitionKey(s.partition));
  for (let i = 0; i < sigs.length; i++) {
    for (let j = i + 1; j < sigs.length; j++) {
      const a = sigs[i]!;
      const b = sigs[j]!;
      if (a.target !== b.target || (!mergeAcrossSources && a.source !== b.source)) continue;
      const join = keys[i] === keys[j] || (a.outputPath === b.outputPath && (refines(a.partition, b.partition) || refines(b.partition, a.partition)));
      if (join) parent[find(i)] = find(j);
    }
  }
  const comps = new Map<number, number[]>();
  sigs.forEach((_, i) => {
    const root = find(i);
    comps.set(root, [...(comps.get(root) ?? []), i]);
  });
  return [...comps.values()]
    .sort((a, b) => cpCompare(sigs[a[0]!]!.function, sigs[b[0]!]!.function) || a[0]! - b[0]!)
    .map((idx, n): Group => {
      const mem = idx.map((i) => sigs[i]!);
      const inputs = new Set(mem.flatMap((s) => s.inputs));
      const parts = new Map<string, Partition>(mem.map((s) => [partitionKey(s.partition), s.partition]));
      const count = (t: Tier) => [...inputs].filter((i) => tierOf.get(i) === t).length;
      return {
        id: `${prefix}${pad(n + 1)}`,
        target: mem[0]!.target,
        function: mem[0]!.function,
        sources: sortStrings(new Set<SourceId>(mem.map((s) => s.source))),
        members: mem.map((s) => s.id),
        channels: sortStrings(new Set(mem.map((s) => s.channel))),
        outputPaths: sortStrings(new Set(mem.map((s) => s.outputPath))),
        diffKinds: sortStrings(new Set(mem.map((s) => s.diffKind))),
        partitions: sortStrings(parts.keys()).map((k) => parts.get(k)!),
        inputs: inputs.size,
        real: count("real"),
        test: count("test"),
        alts: sortStrings(new Set<AltId>(mem.flatMap((s) => s.alts))),
      };
    });
}
