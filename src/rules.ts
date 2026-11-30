import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { type GuardFacts, factKey } from "./records.ts";
import {
  ACTIONS,
  DIFF_KINDS,
  GUARDS,
  SAFETY_KINDS,
  type DivergenceRecord,
  type GuardName,
  type GuardTrip,
  type Matcher,
  type Policy,
  type Rule,
  type RuleId,
  type RuleKind,
  type RuledRecord,
  type RuleSet,
  type Scope,
} from "./types.ts";

// Rule files: parsed with zod at the boundary into a RuleSet, then evaluated per record, guards included.

const oneOrMany = <T extends z.ZodType>(s: T) => z.union([s, z.array(s)]).transform((v) => (Array.isArray(v) ? v : [v]) as z.output<T>[]);
const ruleId = z.string().min(1).transform((s) => s as RuleId);
const kind = z.enum(["safety", "owner", "preset"]);
const status = z.enum(["active", "proposal"]);

const scopeSchema = z.strictObject({
  function: z.string().optional(),
  file: z.string().optional(),
  source: z.string().optional(),
  channel: z.string().optional(),
  outputPath: z.string().optional(),
  audience: oneOrMany(z.enum(["user", "machine", "internal"])).optional(),
});
const matcherSchema = z.strictObject({
  diffKind: oneOrMany(z.enum(DIFF_KINDS)).optional(),
  safety: oneOrMany(z.enum(SAFETY_KINDS)).optional(),
  typeChanged: z.boolean().optional(),
  guard: oneOrMany(z.enum(GUARDS)).optional(),
  unlessGuard: oneOrMany(z.enum(GUARDS)).optional(),
});
const ruleSchema = z
  .strictObject({
    id: ruleId,
    statement: z.string(),
    scope: scopeSchema.nullish(),
    kind,
    matcher: matcherSchema,
    action: z.enum(ACTIONS),
    origin: z.string(),
    status,
  })
  .refine((r) => r.kind !== "safety" || r.action === "escalate", { message: "a safety rule must escalate: nothing may lower the safety floor" });
const policySchema = z.strictObject({
  id: ruleId,
  statement: z.string(),
  kind,
  setting: z.strictObject({ mergeAcrossSources: z.boolean() }),
  origin: z.string(),
  status,
});
const fileSchema = z.strictObject({
  rules: z.array(ruleSchema).nullish(),
  policies: z.array(policySchema).nullish(),
});

/** Drops keys whose value is undefined, so optional fields stay absent rather than undefined. */
const defined = <T extends object>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

const ORDER: Record<RuleKind, number> = { safety: 0, owner: 1, preset: 2 };
const byKind = <T extends { kind: RuleKind }>(xs: T[]) => xs.map((x, i) => ({ x, i })).sort((a, b) => ORDER[a.x.kind] - ORDER[b.x.kind] || a.i - b.i).map((e) => e.x);

/**
 * Builds a RuleSet from parsed rule documents in load order (defaults first, then owner files).
 * Evaluation order is safety, owner, preset, with document order within a kind.
 */
export function parseRules(...docs: unknown[]): RuleSet {
  const rules: Rule[] = [];
  const policies: Policy[] = [];
  docs.forEach((doc, n) => {
    const parsed = fileSchema.safeParse(doc ?? {});
    if (!parsed.success) throw new Error(`rules document ${n + 1}: ${z.prettifyError(parsed.error)}`);
    for (const r of parsed.data.rules ?? []) {
      rules.push({ ...r, scope: defined(r.scope ?? {}) as Scope, matcher: defined(r.matcher) as Matcher });
    }
    for (const p of parsed.data.policies ?? []) policies.push(p);
  });
  const seen = new Set<string>();
  for (const { id } of [...rules, ...policies]) {
    if (seen.has(id)) throw new Error(`rules: duplicate id ${id}`);
    seen.add(id);
  }
  const ordered = byKind(policies);
  return { rules: byKind(rules), policies: ordered, mergeAcrossSources: ordered[0]?.setting.mergeAcrossSources ?? false };
}

/** Reads YAML rule files in order: the defaults first, then the owner's files. */
export function loadRules(...paths: string[]): RuleSet {
  return parseRules(
    ...paths.map((p) => {
      try {
        return parseYaml(readFileSync(p, "utf8")) as unknown;
      } catch (e) {
        throw new Error(`rules: cannot read ${p}: ${(e as Error).message}`);
      }
    }),
  );
}

// ---- glob (Python fnmatch.fnmatchcase) ----

const globCache = new Map<string, RegExp>();
const reEscape = (c: string) => c.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
const classEscape = (c: string) => c.replace(/[\\\]\[^-]/g, "\\$&");

/** `*` any run, `?` one character, `[seq]` / `[!seq]` a class with a-b ranges. Matching is case-sensitive and spans newlines. */
export function globToRegExp(pat: string): RegExp {
  let re = globCache.get(pat);
  if (re) return re;
  const cs = Array.from(pat);
  let out = "";
  for (let i = 0; i < cs.length; i++) {
    const c = cs[i]!;
    if (c === "*") {
      if (!out.endsWith(".*")) out += ".*";
    } else if (c === "?") out += ".";
    else if (c === "[") {
      let j = i + 1;
      if (cs[j] === "!") j++;
      if (cs[j] === "]") j++;
      while (j < cs.length && cs[j] !== "]") j++;
      if (j >= cs.length) {
        out += "\\[";
        continue;
      }
      let body = cs.slice(i + 1, j);
      const negate = body[0] === "!";
      if (negate) body = body.slice(1);
      let cls = "";
      for (let k = 0; k < body.length; k++) {
        const lo = body[k]!;
        if (body[k + 1] === "-" && k + 2 < body.length) {
          const hi = body[k + 2]!;
          if (lo.codePointAt(0)! <= hi.codePointAt(0)!) cls += `${classEscape(lo)}-${classEscape(hi)}`;
          k += 2;
        } else cls += classEscape(lo);
      }
      out += cls ? `[${negate ? "^" : ""}${cls}]` : negate ? "." : "(?!)";
      i = j;
    } else out += reEscape(c);
  }
  re = new RegExp(`^(?:${out})$`, "su");
  globCache.set(pat, re);
  return re;
}

export const globMatch = (s: string, pat: string) => globToRegExp(pat).test(s);

/** Escapes a literal so it matches only itself as a glob. */
export const escapeGlob = (s: string) => s.replace(/[*?[]/g, (c) => `[${c}]`);

// ---- evaluation ----

function scopeOk(scope: Scope, r: DivergenceRecord): boolean {
  const globs = [
    [scope.function, r.function],
    [scope.file, r.file],
    [scope.source, r.source],
    [scope.channel, r.channel],
    [scope.outputPath, r.outputPath],
  ] as const;
  if (globs.some(([pat, v]) => pat !== undefined && !globMatch(v, pat))) return false;
  return scope.audience === undefined || scope.audience.includes(r.audience);
}

function matcherOk(m: Matcher, r: DivergenceRecord, holds: (g: GuardName) => boolean, withUnless: boolean): boolean {
  if (m.diffKind && !m.diffKind.includes(r.diffKind)) return false;
  if (m.safety && (r.safety === null || !m.safety.includes(r.safety))) return false;
  if (m.typeChanged !== undefined && m.typeChanged !== r.typeChanged) return false;
  if (m.guard && !m.guard.every(holds)) return false;
  if (withUnless && m.unlessGuard?.some(holds)) return false;
  return true;
}

/** The guard predicates over all records: `alt-changes-capped-membership` looks across inputs of the same alternative. */
export function guards(records: readonly DivergenceRecord[], facts: GuardFacts): (name: GuardName, r: DivergenceRecord) => boolean {
  const cap = (r: DivergenceRecord) => facts.caps.get(factKey(r)) ?? null;
  const altKey = (r: DivergenceRecord) => `${factKey(r)}|${r.alt}`;
  const memberAtCap = new Set(
    records.filter((r) => r.diffKind === "set-membership" && r.origLen !== null && r.origLen === r.altLen && r.altLen === cap(r)).map(altKey),
  );
  return (name: GuardName, r: DivergenceRecord): boolean => {
    switch (name) {
      case "error-template-collapse":
        return facts.collapsed.get(factKey(r))?.has(r.alt) ?? false;
      case "alt-changes-capped-membership":
        return memberAtCap.has(altKey(r));
      case "truncation-membership":
        return r.origLen === cap(r) && memberAtCap.has(altKey(r));
    }
  };
}

/** First matching rule wins; a record no rule matches is asked. Guard trips count rules an unlessGuard kept from firing. */
export function applyRules(records: readonly DivergenceRecord[], rules: RuleSet, facts: GuardFacts): { records: RuledRecord[]; guardTrips: GuardTrip[] } {
  const guard = guards(records, facts);
  const trips = new Map<string, GuardTrip>();
  const ruled = records.map((r): RuledRecord => {
    const holds = (g: GuardName) => guard(g, r);
    const hit = rules.rules.find((rule) => scopeOk(rule.scope, r) && matcherOk(rule.matcher, r, holds, true));
    if (hit) return { ...r, action: hit.action, rule: hit.id, guardTripped: [] };
    const tripped = new Set<GuardName>();
    for (const rule of rules.rules) {
      const unless = rule.matcher.unlessGuard ?? [];
      if (!unless.length || !scopeOk(rule.scope, r) || !matcherOk(rule.matcher, r, holds, false)) continue;
      const gs = unless.filter(holds);
      gs.forEach((g) => tripped.add(g));
      const k = `${rule.id}|${gs[0]}`;
      const t = trips.get(k);
      if (t) t.records++;
      else trips.set(k, { rule: rule.id, guard: gs[0]!, records: 1 });
    }
    return { ...r, action: "ask", rule: null, guardTripped: [...tripped] };
  });
  return { records: ruled, guardTrips: [...trips.values()] };
}
