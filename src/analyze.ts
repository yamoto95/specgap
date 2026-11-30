import type { Bundle } from "./bundle.ts";
import { cpCompare, cpLength } from "./codec.ts";
import { groups, signatureGroups } from "./group.ts";
import { MESSAGES } from "./messages.ts";
import { buildQuestions } from "./questions.ts";
import { buildRecords } from "./records.ts";
import { applyRules } from "./rules.ts";
import type { AltId, AnalysisReport, Locale, RuleSet, TargetId } from "./types.ts";

// The offline pipeline: observations -> records -> rules -> groups -> questions.

export interface AnalyzeOptions {
  /** One-line questions keyed `${targetId}|${word}`: used for a group of that target whose outputPaths contain the word. */
  titles?: Readonly<Record<string, string>>;
  /** The language of the questions. Default `en`. */
  locale?: Locale;
  /** Also render each question with its real values hidden, for a comment that must not show them. */
  redact?: boolean;
}

export function analyze(bundle: Bundle, rules: RuleSet, opts: AnalyzeOptions = {}): AnalysisReport {
  const built = buildRecords(bundle);
  const { records, guardTrips } = applyRules(built.records, rules, built.facts);
  const tierOf = new Map(bundle.inputs.map((i) => [i.id, i.tier]));
  const visible = records.filter((r) => r.audience !== "internal");
  const sigs = signatureGroups(visible, "S");
  const asked = visible.filter((r) => r.action === "ask");
  const askedSigs = signatureGroups(asked, "AS");
  const askedGroups = groups(askedSigs, tierOf, rules.mergeAcrossSources, "AG");

  const seen = new Map<string, { target: TargetId; alt: AltId; visible: boolean }>();
  for (const r of records) {
    const k = `${r.target}|${r.alt}`;
    const e = seen.get(k) ?? { target: r.target, alt: r.alt, visible: false };
    e.visible ||= r.audience !== "internal";
    seen.set(k, e);
  }

  const locale = opts.locale ?? "en";
  const questions = buildQuestions({ bundle, records, asked, askedSigs, askedGroups, varKeys: built.varKeys, titles: opts.titles ?? {}, locale, redact: opts.redact ?? false });
  return {
    locale,
    records,
    selfDiff: built.selfDiff,
    signatureGroups: sigs,
    groups: groups(sigs, tierOf, rules.mergeAcrossSources, "G"),
    asked: { signatureGroups: askedSigs, groups: askedGroups },
    questions,
    escalations: records.filter((r) => r.action === "escalate"),
    guardTrips,
    proposals: { rules: rules.rules.filter((r) => r.status === "proposal"), policies: rules.policies.filter((p) => p.status === "proposal") },
    internalOnly: [...seen.values()]
      .filter((e) => !e.visible)
      .map(({ target, alt }) => ({ target, alt }))
      .sort((a, b) => cpCompare(a.target, b.target) || cpCompare(a.alt, b.alt)),
    // The trimming in questions.ts can run out of things to drop; this says when it did.
    overBudget: questions.flatMap((q) => (cpLength(q.visibleText) > MESSAGES[locale].budget ? [{ question: q.id, chars: cpLength(q.visibleText) }] : [])),
  };
}
