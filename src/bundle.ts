import { readFileSync, writeFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { z } from "zod";
import type { AltId, Encoded, Input, InputId, InputSource, Observation, SourceId, Target, TargetId, Variant } from "./types.ts";

// A bundle is everything the offline pipeline needs: targets, sources, inputs and observations.
// Observation payloads live in a deduplicated blob table because most alternatives
// produce byte-identical outputs on most inputs.

export const BUNDLE_FORMAT = "specgap/bundle@1";

export interface Bundle {
  targets: Target[];
  sources: InputSource[];
  inputs: Input[];
  observations: Observation[];
}

const encoded: z.ZodType<Encoded> = z.lazy(() =>
  z.union([z.null(), z.boolean(), z.number(), z.string(), z.array(encoded), z.record(z.string(), encoded)]),
);
const channel = z.enum([
  "return-value",
  "argument-mutation",
  "thrown-error",
  "prototype",
  "http-status",
  "response-field",
  "outbound-request",
  "exit-code",
  "stdout",
  "crash",
]);
const audience = z.enum(["user", "machine", "internal"]);
const targetId = z.string().regex(/^.+#.+$/).transform((s) => s as TargetId);
const sourceId = z.string().min(1).transform((s) => s as SourceId);
const inputId = z.string().regex(/^.+#\d+$/).transform((s) => s as InputId);

const fileSchema = z.object({
  format: z.literal(BUNDLE_FORMAT),
  targets: z.array(z.object({ id: targetId, file: z.string(), name: z.string() })),
  sources: z.array(
    z.object({
      id: sourceId,
      entry: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("function"), target: targetId }),
        z.object({ kind: z.literal("http"), route: z.string(), captures: z.array(z.string()) }),
        z.object({ kind: z.literal("cli"), command: z.string() }),
      ]),
      audience,
      audienceByChannel: z.partialRecord(channel, audience),
    }),
  ),
  inputs: z.array(
    z.object({
      id: inputId,
      source: sourceId,
      tier: z.enum(["real", "test", "synthetic"]),
      labels: z.array(z.string()),
      args: encoded,
    }),
  ),
  blobs: z.array(encoded),
  /** [source, input, variant, outBlob, cmpBlob]. variant is "orig", "orig2" or "<targetId>|<altId>". */
  observations: z.array(z.tuple([sourceId, inputId, z.string(), z.number().int(), z.number().int()])),
});

export type BundleFile = z.input<typeof fileSchema>;

export function variantKey(v: Variant): string {
  return v.kind === "original" ? (v.run === 1 ? "orig" : "orig2") : `${v.target}|${v.alt}`;
}

function parseVariant(key: string, targets: ReadonlySet<string>): Variant {
  if (key === "orig") return { kind: "original", run: 1 };
  if (key === "orig2") return { kind: "original", run: 2 };
  const m = /^(.+)\|(alt\d+)$/.exec(key);
  if (!m || !targets.has(m[1]!)) throw new Error(`bundle: unknown variant ${key}`);
  return { kind: "alternative", target: m[1] as TargetId, alt: m[2] as AltId };
}

export function parseBundle(raw: unknown): Bundle {
  const f = fileSchema.parse(raw);
  const targets = new Set(f.targets.map((t) => t.id as string));
  const sources = new Set(f.sources.map((s) => s.id as string));
  const inputs = new Set(f.inputs.map((i) => i.id as string));
  for (const s of f.sources) {
    if (s.entry.kind === "function" && !targets.has(s.entry.target)) throw new Error(`bundle: source ${s.id} calls unknown target ${s.entry.target}`);
  }
  for (const i of f.inputs) if (!sources.has(i.source)) throw new Error(`bundle: input ${i.id} has unknown source ${i.source}`);
  const blob = (n: number): Encoded => {
    const b = f.blobs[n];
    if (b === undefined) throw new Error(`bundle: blob ${n} out of range`);
    return b;
  };
  const observations = f.observations.map(([source, input, v, out, cmp]): Observation => {
    if (!sources.has(source)) throw new Error(`bundle: observation has unknown source ${source}`);
    if (!inputs.has(input)) throw new Error(`bundle: observation has unknown input ${input}`);
    return { source, input, variant: parseVariant(v, targets), out: blob(out), cmp: blob(cmp) };
  });
  return {
    targets: f.targets,
    sources: f.sources.map((s) => ({ ...s, audienceByChannel: s.audienceByChannel })),
    inputs: f.inputs,
    observations,
  };
}

export function readBundle(path: string): Bundle {
  const bytes = readFileSync(path);
  const text = (path.endsWith(".gz") ? gunzipSync(bytes) : bytes).toString("utf8");
  return parseBundle(JSON.parse(text));
}

/** Writes a bundle with a deduplicated blob table. Rows keep the given order. */
export function writeBundle(path: string, b: Bundle): void {
  const blobs: Encoded[] = [];
  const index = new Map<string, number>();
  const ref = (e: Encoded): number => {
    const key = JSON.stringify(e);
    let n = index.get(key);
    if (n === undefined) {
      n = blobs.length;
      blobs.push(e);
      index.set(key, n);
    }
    return n;
  };
  const file = {
    format: BUNDLE_FORMAT,
    targets: b.targets,
    sources: b.sources,
    inputs: b.inputs,
    blobs,
    observations: b.observations.map((o) => [o.source, o.input, variantKey(o.variant), ref(o.out), ref(o.cmp)]),
  };
  const text = JSON.stringify(file);
  writeFileSync(path, path.endsWith(".gz") ? gzipSync(text, { level: 9 }) : text);
}
