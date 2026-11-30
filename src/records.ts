import type { Bundle } from "./bundle.ts";
import { canon, cpCompare, cpLength, decode, isObject, short, sortStrings } from "./codec.ts";
import {
  type Leaf,
  channelOf,
  concretePath,
  diff,
  errorContext,
  getPath,
  isErrorOutput,
  maskNumbers,
  normalizedPath,
  stepNormalized,
  varKeyParents,
} from "./diff.ts";
import { partitionOf } from "./partition.ts";
import { type SafetyEvent, detectSafety } from "./safety.ts";
import type { AltId, DivergenceRecord, Encoded, InputId, InputSource, Observation, SourceId, Target, TargetId, Value, VariantLabel } from "./types.ts";

// Observations -> one divergence record per leaf where an alternative's output differs from the
// original's on one input.

/** Facts the guards read. Keys are `${target}|${source}|${outputPath}`. */
export interface GuardFacts {
  /** Alternatives that word two different original message templates the same way at this path. */
  collapsed: Map<string, Set<AltId>>;
  /** The longest list the original produced at this path, over all inputs of the source. */
  caps: Map<string, number | null>;
}

export const factKey = (r: { target: TargetId; source: SourceId; outputPath: string }) => `${r.target}|${r.source}|${r.outputPath}`;

export interface RecordsResult {
  records: DivergenceRecord[];
  /** Inputs where the original's second run differs from its first (or is missing). */
  selfDiff: { source: SourceId; input: InputId }[];
  facts: GuardFacts;
  /** Normalized parent paths whose keys are data, per source. */
  varKeys: Map<SourceId, Set<string>>;
}

/** Shared decoding and equality caches. Observation payloads are immutable, so caching by reference is safe. */
export class Decoded {
  private readonly values = new WeakMap<object, Value>();
  private readonly texts = new WeakMap<object, string>();
  value(e: Encoded): Value {
    if (e === null || typeof e !== "object") return e;
    let v = this.values.get(e);
    if (v === undefined) this.values.set(e, (v = decode(e)));
    return v;
  }
  same(a: Encoded, b: Encoded): boolean {
    return a === b || this.text(a) === this.text(b);
  }
  private text(e: Encoded): string {
    if (e === null || typeof e !== "object") return JSON.stringify(e);
    let t = this.texts.get(e);
    if (t === undefined) this.texts.set(e, (t = JSON.stringify(e)));
    return t;
  }
}

/** The bundle indexed the way the record builder reads it. */
export interface Index {
  sources: Map<SourceId, InputSource>;
  inputs: Map<InputId, Bundle["inputs"][number]>;
  /** Input ids of each source in input-number order. */
  inputsOf: Map<SourceId, InputId[]>;
  orig: Map<InputId, Observation>;
  orig2: Map<InputId, Observation>;
  /** target -> source -> alt -> input -> observation */
  alts: Map<TargetId, Map<SourceId, Map<AltId, Map<InputId, Observation>>>>;
  targets: Target[];
}

const inputNumber = (id: InputId) => Number(id.slice(id.lastIndexOf("#") + 1));

export function indexBundle(b: Bundle): Index {
  const inputsOf = new Map<SourceId, InputId[]>();
  for (const i of b.inputs) inputsOf.set(i.source, [...(inputsOf.get(i.source) ?? []), i.id]);
  for (const ids of inputsOf.values()) ids.sort((x, y) => inputNumber(x) - inputNumber(y));
  const orig = new Map<InputId, Observation>();
  const orig2 = new Map<InputId, Observation>();
  const alts: Index["alts"] = new Map();
  for (const o of b.observations) {
    const v = o.variant;
    if (v.kind === "original") {
      const m = v.run === 1 ? orig : orig2;
      if (!m.has(o.input)) m.set(o.input, o);
      continue;
    }
    let bySource = alts.get(v.target);
    if (!bySource) alts.set(v.target, (bySource = new Map()));
    let byAlt = bySource.get(o.source);
    if (!byAlt) bySource.set(o.source, (byAlt = new Map()));
    let byInput = byAlt.get(v.alt);
    if (!byInput) byAlt.set(v.alt, (byInput = new Map()));
    if (!byInput.has(o.input)) byInput.set(o.input, o);
  }
  const targets = [...b.targets].sort((x, y) => cpCompare(x.name, y.name) || cpCompare(x.id, y.id));
  return {
    sources: new Map(b.sources.map((s) => [s.id, s])),
    inputs: new Map(b.inputs.map((i) => [i.id, i])),
    inputsOf,
    orig,
    orig2,
    alts,
    targets,
  };
}

const MISSING: SafetyEvent = { kind: "crash", message: "missing row" };
const sameSafety = (a: SafetyEvent | null, b: SafetyEvent | null) => a === b || (a !== null && b !== null && a.kind === b.kind && a.message === b.message);

export function buildRecords(bundle: Bundle): RecordsResult {
  const ix = indexBundle(bundle);
  const dec = new Decoded();
  const records: DivergenceRecord[] = [];
  const facts: GuardFacts = { collapsed: new Map(), caps: new Map() };
  const varKeys = new Map<SourceId, Set<string>>();

  const selfDiff: RecordsResult["selfDiff"] = [];
  for (const [source, ids] of [...ix.inputsOf].sort((a, b) => cpCompare(a[0], b[0]))) {
    for (const input of ids) {
      const x = ix.orig.get(input);
      const y = ix.orig2.get(input);
      if (x && (!y || !dec.same(x.cmp, y.cmp))) selfDiff.push({ source, input });
    }
  }

  for (const target of ix.targets) {
    const bySource = ix.alts.get(target.id);
    if (!bySource) continue;
    for (const sourceId of sortStrings(bySource.keys())) {
      const source = ix.sources.get(sourceId)!;
      const altRows = bySource.get(sourceId)!;
      const origIds = (ix.inputsOf.get(sourceId) ?? []).filter((i) => ix.orig.has(i));
      let vk = varKeys.get(sourceId);
      if (!vk) varKeys.set(sourceId, (vk = varKeyParents(origIds.map((i) => dec.value(ix.orig.get(i)!.cmp)))));
      const alts = sortStrings(altRows.keys());
      const variants: VariantLabel[] = ["orig", ...alts];
      const rowOf = (v: VariantLabel, i: InputId) => (v === "orig" ? ix.orig.get(i) : altRows.get(v)!.get(i));
      const mine: DivergenceRecord[] = [];

      for (const alt of alts) {
        for (const i of origIds) {
          const x = ix.orig.get(i)!;
          const y = altRows.get(alt)!.get(i);
          if (y && dec.same(x.cmp, y.cmp)) continue;
          const input = ix.inputs.get(i)!;
          const cache = new Map<VariantLabel, Value>();
          const val = (v: VariantLabel): Value => {
            let o = cache.get(v);
            if (o === undefined) {
              const row = rowOf(v, i);
              o = row ? dec.value(row.cmp) : { crash: true };
              cache.set(v, o);
            }
            return o;
          };
          const a = val("orig");
          const b = val(alt);
          // A missing or malformed alternative row counts as a crash; a malformed original row as no event.
          const sa = isObject(x.out) ? detectSafety(dec.value(x.out)) : null;
          const sb = y && isObject(y.out) ? detectSafety(dec.value(y.out)) : MISSING;
          let leaves: Leaf[];
          let safety: DivergenceRecord["safety"] = null;
          if (!sameSafety(sa, sb)) {
            leaves = [{ parts: [], diffKind: "crash", typeChanged: false, a: sa ? sa.message : short(a), b: sb ? sb.message : short(b) }];
            safety = (sb ?? sa)!.kind;
          } else {
            leaves = diff(a, b, errorContext(source.entry, a, b));
          }
          for (const leaf of leaves) {
            const partition = partitionOf(variants, (v) => canon(getPath(val(v), leaf.parts)));
            const channel = leaf.diffKind === "crash" ? "crash" : channelOf(source.entry, leaf.parts);
            const rec: DivergenceRecord = {
              target: target.id,
              function: target.name,
              file: target.file,
              source: sourceId,
              audience: source.audienceByChannel[channel] ?? source.audience,
              input: i,
              tier: input.tier,
              label: input.labels[0] ?? "",
              inputPreview: short(dec.value(input.args), 160),
              alt,
              channel,
              outputPath: normalizedPath(leaf.parts, vk) || "<whole>",
              concretePath: concretePath(leaf.parts) || "<whole>",
              diffKind: leaf.diffKind,
              typeChanged: leaf.typeChanged,
              safety,
              originalValue: short(leaf.a),
              altValue: short(leaf.b),
              partition,
              origLen: Array.isArray(leaf.a) ? leaf.a.length : null,
              altLen: Array.isArray(leaf.b) ? leaf.b.length : null,
            };
            mine.push(rec);
            records.push(rec);
          }
        }
      }
      collectFacts(facts, { target: target.id, source, origIds, alts, rowOf, dec, varKeys: vk, mine, ix });
    }
  }
  return { records, selfDiff, facts, varKeys };
}

// ---- guard facts ----

function collectFacts(
  facts: GuardFacts,
  c: {
    target: TargetId;
    source: InputSource;
    origIds: InputId[];
    alts: AltId[];
    rowOf: (v: VariantLabel, i: InputId) => Observation | undefined;
    dec: Decoded;
    varKeys: Set<string>;
    mine: DivergenceRecord[];
    ix: Index;
  },
) {
  const key = (outputPath: string) => factKey({ target: c.target, source: c.source.id, outputPath });
  const errPaths = sortStrings(new Set(c.mine.filter((r) => r.diffKind === "error-wording-only").map((r) => r.outputPath)));
  if (errPaths.length) {
    // One mask for the whole input set of the source.
    const toks = inputTokens((c.ix.inputsOf.get(c.source.id) ?? []).map((i) => c.dec.value(c.ix.inputs.get(i)!.args)));
    const tpl = memo((m: string) => template(m, toks));
    for (const path of errPaths) {
      // variant -> input -> messages at this path, error outputs only
      const msgs = (v: VariantLabel): Map<InputId, string[]> => {
        const out = new Map<InputId, string[]>();
        const ids = v === "orig" ? c.origIds : [...(c.ix.alts.get(c.target)?.get(c.source.id)?.get(v)?.keys() ?? [])];
        for (const i of ids) {
          const row = c.rowOf(v, i);
          if (!row) continue;
          const o = c.dec.value(row.cmp);
          if (isErrorOutput(c.source.entry, o)) out.set(i, valuesAt(o, path, c.varKeys).flatMap(stringsIn));
        }
        return out;
      };
      const orig = msgs("orig");
      for (const alt of c.alts) {
        const mine = msgs(alt);
        const into = new Map<string, Set<string>>();
        for (const [i, om] of orig) {
          const am = mine.get(i);
          if (!am) continue;
          for (const [o, a] of pairLines(om, am)) {
            const t = tpl(a);
            let s = into.get(t);
            if (!s) into.set(t, (s = new Set()));
            s.add(tpl(o));
          }
        }
        if ([...into.values()].some((s) => s.size > 1)) {
          let set = facts.collapsed.get(key(path));
          if (!set) facts.collapsed.set(key(path), (set = new Set()));
          set.add(alt);
        }
      }
    }
  }
  const listPaths = sortStrings(new Set(c.mine.filter((r) => r.diffKind === "ordering-only" || r.diffKind === "set-membership").map((r) => r.outputPath)));
  for (const path of listPaths) {
    const lens = c.origIds.flatMap((i) => valuesAt(c.dec.value(c.rowOf("orig", i)!.cmp), path, c.varKeys).filter(Array.isArray).map((x) => x.length));
    facts.caps.set(key(path), lens.length ? Math.max(...lens) : null);
  }
}

const memo = <T>(f: (s: string) => T) => {
  const m = new Map<string, T>();
  return (s: string): T => {
    let v = m.get(s);
    if (v === undefined) m.set(s, (v = f(s)));
    return v;
  };
};

/** Every value in o whose normalized path is `norm`. */
export function valuesAt(o: Value, norm: string, varKeys: ReadonlySet<string>): Value[] {
  const out: Value[] = [];
  const walk = (v: Value, at: string) => {
    if (at === norm) {
      out.push(v);
      return;
    }
    if (!norm.startsWith(at)) return;
    if (Array.isArray(v)) for (const x of v) walk(x, at + "[*]");
    else if (isObject(v)) for (const [k, x] of Object.entries(v)) walk(x, stepNormalized(at, k, varKeys));
  };
  walk(o, "");
  return out;
}

const stringsIn = (v: Value): string[] =>
  typeof v === "string" ? [v] : Array.isArray(v) ? v.flatMap(stringsIn) : isObject(v) ? Object.values(v).flatMap(stringsIn) : [];

/** Strings and keys of at least 2 code points in the inputs, longest first (ties in code point order). */
export function inputTokens(args: Value[]): string[] {
  const toks = new Set<string>();
  const walk = (v: Value) => {
    if (typeof v === "string") {
      if (cpLength(v) >= 2) toks.add(v);
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (isObject(v)) {
      for (const [k, x] of Object.entries(v)) {
        if (cpLength(k) >= 2) toks.add(k);
        walk(x);
      }
    }
  };
  args.forEach(walk);
  return [...toks].sort((a, b) => cpLength(b) - cpLength(a) || cpCompare(a, b));
}

const QUOTED = /"[^"]*"|「[^」]*」|'[^']*'/gu;
// Python's \b is Unicode-aware: a word character is a letter, a number or "_".
const LITERAL = /(?<![\p{L}\p{N}_])(?:undefined|null|true|false|NaN)(?![\p{L}\p{N}_])/gu;

/** Fixed wording of a message: input-derived names -> <in>; every data value (quoted string, literal, number) -> <val>. */
export function template(msg: string, toks: readonly string[]): string {
  let m = msg;
  for (const t of toks) m = m.replaceAll(t, "<in>");
  m = m.replace(QUOTED, "<val>").replace(LITERAL, "<val>");
  return maskNumbers(m, "<val>");
}

function commonPrefix(a: string, b: string): number {
  const x = Array.from(a);
  const y = Array.from(b);
  let n = 0;
  while (n < x.length && n < y.length && x[n] === y[n]) n++;
  return n;
}

/** Pairs each original message with the alternative message sharing the longest prefix (first one on a tie). */
export function pairLines(orig: string[], alt: string[]): [string, string][] {
  if (!alt.length) return [];
  return orig.map((o) => {
    let best = alt[0]!;
    let bestN = commonPrefix(o, best);
    for (const a of alt.slice(1)) {
      const n = commonPrefix(o, a);
      if (n > bestN) [best, bestN] = [a, n];
    }
    return [o, best];
  });
}

