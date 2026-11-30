import type { Bundle } from "./bundle.ts";
import { cpCompare, isObject } from "./codec.ts";
import { Decoded } from "./records.ts";
import { detectSafety } from "./safety.ts";
import type { ReplayFinding, ReplayReport, RuleSet } from "./types.ts";

// Replay: the original code's recorded outcomes on real inputs, checked against the safety floor.
// No alternative is involved.

/** Each safety event maps to the first safety rule whose matcher lists its kind; an event no safety rule lists is not a finding. */
export function replay(bundle: Bundle, rules: RuleSet): ReplayReport {
  const safetyRules = rules.rules.filter((r) => r.kind === "safety");
  const inputs = new Map(bundle.inputs.map((i) => [i.id, i]));
  const dec = new Decoded();
  const seen = new Set<string>();
  const findings: ReplayFinding[] = [];
  for (const o of bundle.observations) {
    if (o.variant.kind !== "original" || o.variant.run !== 1) continue;
    const key = `${o.source}|${o.input}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // An outcome that is not an envelope object means the process produced nothing readable.
    const ev = detectSafety(isObject(o.out) ? dec.value(o.out) : { crash: true });
    if (!ev) continue;
    const rule = safetyRules.find((r) => r.matcher.safety?.includes(ev.kind));
    if (!rule) continue;
    const input = inputs.get(o.input)!;
    findings.push({ source: o.source, input: o.input, tier: input.tier, label: input.labels[0] ?? "", safety: ev.kind, message: ev.message, rule: rule.id });
  }
  const n = (id: string) => Number(id.slice(id.lastIndexOf("#") + 1));
  findings.sort((a, b) => cpCompare(a.source, b.source) || n(a.input) - n(b.input));
  return { inputsScanned: seen.size, findings };
}
