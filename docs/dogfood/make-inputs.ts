// Builds the real inputs of the dogfood run from specgap's public acceptance fixtures:
// the examples/shop run with its cached alternatives, the dogfood edge probes, the void live run's
// resolver answers, and the quotes the shop acceptance test scripts. Private fixtures stay out, so
// everything this writes can be published.
//
//   node docs/dogfood/make-inputs.ts
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canon } from "../../src/codec.ts";
import { diff, errorContext } from "../../src/diff.ts";
import { encode } from "../../src/encode.ts";
import { buildRecords } from "../../src/records.ts";
import { analyze, cachedSource, decode, gatherEvidence, loadRules, parseRules, readBundle, run, topicOf, type Bundle, type Value } from "../../src/index.ts";

const ROOT = join(import.meta.dirname, "../..");
const SHOP = join(ROOT, "examples/shop");
const OUT = join(import.meta.dirname, "inputs");
const DEFAULT_RULES = join(ROOT, "rules/default.yml");

type Row = { args: unknown[]; labels: string[]; tier: "real" | "test" | "synthetic" };
const write = (name: string, rows: Row[]) => {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const r of rows) {
    const args = JSON.stringify(encode(r.args));
    if (seen.has(args)) continue;
    seen.add(args);
    lines.push(JSON.stringify({ args: JSON.parse(args), labels: r.labels, tier: r.tier }));
  }
  writeFileSync(join(OUT, `${name}.jsonl`), lines.join("\n") + "\n");
  console.log(`${name}.jsonl: ${lines.length} inputs, ${(Buffer.byteLength(lines.join("\n")) / 1024).toFixed(0)} KiB`);
};

// ---- the shop run, the same one the shop acceptance test pins ----
const tmp = mkdtempSync(join(tmpdir(), "specgap-dogfood-"));
const cached = cachedSource(join(SHOP, "specgap-alternatives"));
const shop = await run({ root: SHOP, alternatives: cached, select: { kind: "ids", ids: cached.entries.map((e) => e.target) }, out: tmp });
const bundle: Bundle = readBundle(join(shop.outDir, "bundle.json.gz"));
rmSync(tmp, { recursive: true, force: true });
const label = (input: string) => bundle.inputs.find((i) => i.id === input)?.labels[0] ?? input;
const tierOf = (input: string) => bundle.inputs.find((i) => i.id === input)!.tier;

mkdirSync(OUT, { recursive: true });

// ---- classifyLeaf: every leaf the shop's alternatives diverged at, as diff() hands it over ----
{
  const rows: Row[] = [];
  const orig = new Map(bundle.observations.filter((o) => o.variant.kind === "original" && o.variant.run === 1).map((o) => [o.input, o]));
  for (const o of bundle.observations) {
    if (o.variant.kind !== "alternative") continue;
    const x = orig.get(o.input);
    if (!x) continue;
    const a = decode(x.cmp) as Value;
    const b = decode(o.cmp) as Value;
    if (canon(a) === canon(b)) continue;
    const entry = bundle.sources.find((s) => s.id === o.source)!.entry;
    const err = errorContext(entry, a, b);
    for (const leaf of diff(a, b, err)) {
      rows.push({ args: [leaf.a, leaf.b, err], labels: [`${label(o.input)}, ${o.variant.target.split("#")[1]} ${o.variant.alt} at ${leaf.parts.join(".") || "<whole>"}`], tier: tierOf(o.input) });
    }
  }
  write("classify-leaf", rows);
}

// ---- detectSafety: the edge probes, and every outcome the shop run recorded ----
{
  const { probes } = JSON.parse(readFileSync(join(ROOT, "test/fixtures/dogfood-edge/probes.json"), "utf8")) as { probes: { outcome: Value; expected: string | null }[] };
  const rows: Row[] = probes.map((p, i) => ({ args: [p.outcome], labels: [`edge probe ${i + 1} (expected ${p.expected ?? "none"})`], tier: "test" }));
  for (const o of bundle.observations) {
    const who = o.variant.kind === "original" ? "original" : `${o.variant.target.split("#")[1]} ${o.variant.alt}`;
    rows.push({ args: [decode(o.out)], labels: [`${label(o.input)}, ${who}`], tier: tierOf(o.input) });
  }
  write("detect-safety", rows);
}

// ---- the rule sets: the defaults, and the defaults plus one answer to the shop's first questions ----
const defaults = loadRules(DEFAULT_RULES);
const defaultsDoc = { rules: defaults.rules, policies: defaults.policies };
const first = analyze(bundle, defaults);
const variants: { name: string; rules: ReturnType<typeof loadRules> }[] = [{ name: "default rules", rules: defaults }];
for (const q of first.questions.slice(0, 3))
  for (const o of q.options) variants.push({ name: `default rules + answer (${o.letter}) to ${q.id}`, rules: parseRules(defaultsDoc, { rules: [o.rule] }) });

// ---- applyRules: the shop's records under each rule set ----
{
  const built = buildRecords(bundle);
  write("apply-rules", variants.map((v) => ({ args: [built.records, v.rules, built.facts], labels: [`shop, ${v.name}`], tier: "real" })));
}

// ---- groups: the shop's signature groups, visible and asked, with and without merging across sources ----
{
  const tiers = new Map(bundle.inputs.map((i) => [i.id, i.tier]));
  const rows: Row[] = [];
  for (const v of variants) {
    const a = analyze(bundle, v.rules);
    for (const merge of [true, false]) {
      rows.push({ args: [a.signatureGroups, tiers, merge, "G"], labels: [`shop visible, ${v.name}, merge ${merge}`], tier: "real" });
      rows.push({ args: [a.asked.signatureGroups, tiers, merge, "AG"], labels: [`shop asked, ${v.name}, merge ${merge}`], tier: "real" });
    }
  }
  write("groups", rows);
}

// ---- verifyQuote: the quotes the resolver gave or the shop acceptance test scripts, on the shop's evidence ----
{
  const { answers } = JSON.parse(readFileSync(join(ROOT, "test/fixtures/void-run-1/answers.json"), "utf8")) as { answers: string[] };
  const groupOf = (fn: string, has: string) => first.asked.groups.find((g) => g.function === fn && g.alts.includes(has as never))!;
  const cases: { fn: string; alt: string; quotes: { file: string; text: string; supports: "current" | "alternative" | "neither" }[]; from: string }[] = [
    ...answers.map((raw, i) => ({ fn: "summarizeCart", alt: "alt5", quotes: (JSON.parse(raw.split("\n```")[0]!) as { quotes: [] }).quotes, from: `void run 1 answer ${i + 1}` })),
    { fn: "topSellers", alt: "alt1", quotes: [{ file: "src/orders.ts", text: "The best-selling products by units sold, most first.", supports: "current" }], from: "scripted keep" },
    { fn: "discountedCents", alt: "alt3", quotes: [{ file: "README.md", text: "How a price that lands on a fraction of a cent rounds", supports: "alternative" }], from: "scripted fix" },
  ];
  const rows: Row[] = [];
  for (const c of cases) {
    const g = groupOf(c.fn, c.alt);
    const q = first.questions.find((x) => x.group === g.id)!;
    const target = first.records.find((r) => r.target === g.target)!;
    const evidence = gatherEvidence(SHOP, { file: target.file, name: target.function }, ["README.md"]);
    const topic = topicOf(g, q, first.records.filter((r) => r.target === g.target));
    c.quotes.forEach((quote, k) => {
      const where = `${c.from}, quote ${k + 1} (${quote.file})`;
      rows.push({ args: [quote, evidence, topic], labels: [where], tier: "real" });
      // The same quote, reflowed, cut short, and named against another file.
      rows.push({ args: [{ ...quote, text: quote.text.replace(/ /g, "\n  ") }, evidence, topic], labels: [`${where}, reflowed`], tier: "synthetic" });
      rows.push({ args: [{ ...quote, text: quote.text.slice(0, 7) }, evidence, topic], labels: [`${where}, first 7 characters`], tier: "synthetic" });
      rows.push({ args: [{ ...quote, file: quote.file === "README.md" ? target.file : "README.md" }, evidence, topic], labels: [`${where}, other file`], tier: "synthetic" });
    });
  }
  write("verify-quote", rows);
}
