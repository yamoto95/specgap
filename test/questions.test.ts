import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { analyze, loadRules, parseRules, renderQuestions, replay } from "../src/index.ts";
import { DEFAULT_RULES, bundle, cpLen, readYaml, returns, rule } from "./helpers.ts";

const defaults = readYaml(DEFAULT_RULES);
const yamlIn = (details: string) => parseYaml(/```yaml\n([\s\S]*?)```/.exec(details)![1]!) as object[];

// A list of priced items: alt1 changes the price of the first item, alt2 also renames it.
const priced = () =>
  bundle({
    sources: [
      returns(
        "s",
        [[{ price: 1, name: "a" }, { price: 2, name: "b" }], [{ price: 3, name: "c" }]],
        { alt1: [[{ price: 9, name: "a" }, { price: 2, name: "b" }], [{ price: 3, name: "c" }]] },
        { inputs: [{ labels: ["cart A"] }, { labels: ["cart B"] }] },
      ),
    ],
  });

describe("a question", () => {
  it("says what changes and what does not, from the paths that diverged and those that did not", () => {
    const [q] = analyze(priced(), parseRules()).questions;
    expect(q!.changes).toEqual(["return value (price)"]);
    expect(q!.unchanged).toEqual(["return value (name)"]);
    expect(q!.visibleText).toContain("- Changes: return value (`price`)\n- Unchanged: return value (`name`)\n");
  });

  it("shows one example with a value per class of variants", () => {
    const b = bundle({ sources: [returns("s", [1], { alt1: [2], alt2: [3], alt3: [1] }, { inputs: [{ labels: ["case X"] }] })] });
    const [q] = analyze(b, parseRules()).questions;
    expect(q!.example).toEqual({
      input: "s#0",
      label: "case X",
      path: "ok",
      values: [
        { variants: ["orig", "alt3"], value: "1" },
        { variants: ["alt1"], value: "2" },
        { variants: ["alt2"], value: "3" },
      ],
    });
    expect(q!.visibleText).toContain("  - current (original, alt3) = `1`\n  - alt1 = `2`\n  - alt2 = `3`");
  });

  it("prefers a real input as the example over a test input", () => {
    const b = bundle({ sources: [{ ...returns("s", [1, 1], { alt1: [2, 2], alt2: [3, 2] }), inputs: [{ tier: "test" }, { tier: "real" }] }] });
    expect(analyze(b, parseRules()).questions[0]!.example.input).toBe("s#1");
  });

  it("counts the inputs it happened on, by tier, and names the alternatives", () => {
    const b = bundle({ sources: [{ ...returns("s", [1, 1, 1], { alt1: [2, 2, 2] }), inputs: [{ tier: "real" }, { tier: "real" }, { tier: "test" }] }] });
    expect(analyze(b, parseRules()).questions[0]!.visibleText).toContain("- Happens on: 2 real, 1 test inputs (1 alternative: alt1)");
  });

  it("offers pin, fix and ignore over one scope that the visible text names", () => {
    const [q] = analyze(priced(), parseRules()).questions;
    expect(q!.options.map((o) => [o.letter, o.rule.action, o.rule.kind])).toEqual([
      ["a", "pin", "owner"],
      ["b", "escalate", "owner"],
      ["c", "ignore", "owner"],
    ]);
    expect(new Set(q!.options.map((o) => JSON.stringify(o.rule.scope))).size).toBe(1);
    expect(q!.visibleText).toContain("(a) Pin the current behavior (scope: `f` at `ok[*].price`)");
    expect(yamlIn(q!.detailsText)).toEqual(q!.options.map((o) => ({ ...o.rule })));
  });

  it("answer (c): the rule from the details, added as an owner file, stops the question", () => {
    const first = analyze(priced(), loadRules(DEFAULT_RULES));
    expect(first.questions).toHaveLength(1);
    const added = yamlIn(first.questions[0]!.detailsText).filter((r) => (r as { action: string }).action === "ignore");
    const second = analyze(priced(), parseRules(defaults, { rules: added }));
    expect(second.questions).toEqual([]);
    expect(second.records.map((r) => [r.action, r.rule?.replace(/[0-9a-f]{8}$/, "…")])).toEqual([["ignore", "O-f-…"]]);
  });

  it("answer (a) pins the behavior on the same scope", () => {
    const first = analyze(priced(), loadRules(DEFAULT_RULES));
    const added = yamlIn(first.questions[0]!.detailsText).filter((r) => (r as { action: string }).action === "pin");
    expect(analyze(priced(), parseRules(defaults, { rules: added })).records.map((r) => r.action)).toEqual(["pin"]);
  });

  it("uses a given title when its word is in the group's output path, else a default one", () => {
    const given = analyze(priced(), parseRules(), { titles: { "src/t.ts#f|price": "値段はどちら？" } }).questions[0]!;
    expect([given.title, given.titleSource]).toEqual(["値段はどちら？", "given"]);
    // The config's text, shown as it is: a title cannot add a heading, a link or a mention.
    expect(given.visibleText.startsWith("## Q1. `値段はどちら？`\n")).toBe(true);
    const other = analyze(priced(), parseRules(), { titles: { "src/t.ts#f|name": "名前は？", "src/t.ts#g|price": "別の関数" } }).questions[0]!;
    expect(other.titleSource).toBe("default");
    expect(other.title).toBe("f: which value is right for return value (price)?");
  });

  it("writes the same question in Japanese with locale ja, with the same rules behind its options", () => {
    const [en] = analyze(priced(), parseRules()).questions;
    const [ja] = analyze(priced(), parseRules(), { locale: "ja" }).questions;
    expect(ja!.visibleText).toContain("- 変わる: 戻り値 `price`\n- 変わらない: 戻り値 `name`\n");
    expect(ja!.visibleText).toContain("(a) いまの動きに固定する（範囲: `f` の `ok[*].price`）");
    expect(ja!.title).toBe("f の 戻り値 priceの中身を、どの動きにしますか？");
    const rules = (q: typeof en) => q!.options.map((o) => ({ ...o.rule, statement: "" }));
    expect(rules(ja)).toEqual(rules(en));
  });
});

describe("the budget above the details fold (900 code points in English, 600 in Japanese)", () => {
  const keys = Array.from({ length: 40 }, (_, i) => `field_with_a_long_descriptive_name_${String(i).padStart(2, "0")}`);
  const wide = (v: number) => Object.fromEntries(keys.map((k, i) => [k, i === 0 ? v : i]));

  it("trims unchanged places with an 'N more' tail and keeps the full list for the details", () => {
    const [q] = analyze(bundle({ sources: [returns("s", [wide(0)], { alt1: [wide(1)] })] }), parseRules()).questions;
    expect(cpLen(q!.visibleText)).toBeLessThanOrEqual(900);
    expect(q!.visibleText).toMatch(/- Unchanged: .*; \d+ more\n/);
    expect(q!.visibleText).not.toContain(keys[39]);
    expect(q!.unchanged.join()).toContain(keys[39]);
    expect(q!.detailsText).toContain(keys[39]);
  });

  it("trims partition lines first, from the finest, before any place", () => {
    // Input i gives alternative a the value 1 or 2 by bit a of i: 16 different splits of the five alternatives.
    const n = 32;
    const alts = Object.fromEntries(Array.from({ length: 5 }, (_, a) => [`alt${a + 1}`, Array.from({ length: n }, (_, i) => ((i >> a) & 1) + 1)]));
    const [q] = analyze(bundle({ sources: [returns("s", Array.from({ length: n }, () => 0), alts)] }), parseRules()).questions;
    expect(q!.partitions).toHaveLength(16);
    expect(cpLen(q!.visibleText)).toBeLessThanOrEqual(900);
    const lines = q!.visibleText.split("\n");
    const shown = lines.slice(lines.indexOf("- How the variants split (finer further down):") + 1, lines.indexOf("- Options:"));
    const rest = Number(/^ {2}- (\d+) more$/.exec(shown.at(-1)!)![1]);
    expect(shown.length - 1 + rest).toBe(16);
    expect(shown[0]!.split(" / ")).toHaveLength(2); // the coarsest split, original against all five
    expect(q!.visibleText).toContain("- Changes: return value\n");
  });

  it("reports a question it could not trim to the budget, and none it could", () => {
    // 30 alternatives that each return a different value: one example line per value, which is never trimmed.
    const alts = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`alt${i + 1}`, [`value number ${i}`.padEnd(50, "y")]]));
    const r = analyze(bundle({ sources: [returns("s", ["now".padEnd(50, "z")], alts)] }), parseRules());
    expect(r.overBudget).toEqual([{ question: "Q1", chars: cpLen(r.questions[0]!.visibleText) }]);
    expect(r.overBudget[0]!.chars).toBeGreaterThan(900);
    expect(analyze(bundle({ sources: [returns("s", [wide(0)], { alt1: [wide(1)] })] }), parseRules()).overBudget).toEqual([]);
  });
});

describe("renderQuestions", () => {
  it("puts must-fix items first, then the questions, what the rules removed, and the proposals in effect", () => {
    const b = bundle({
      sources: [
        returns("s", [[1, 2], [1, 2]], { alt1: [[2, 1], [1, 2]] }, { audience: "machine" }),
        { id: "u", inputs: [{ labels: ["crashes"] }], orig: [{ throws: "TypeError", msg: "Cannot read properties of undefined (reading 'x')" }], alts: {} },
        returns("v", [{ total: 1 }], { alt1: [{ total: 2 }] }),
      ],
    });
    // An owner file with a rule and a policy that its owner has not confirmed yet.
    const unconfirmed = {
      rules: [{ ...rule("O-maybe-format", "owner", { diffKind: ["number-format-only"] }, "ignore"), status: "proposal" }],
      policies: [{ id: "O-maybe-per-source", statement: "per source", kind: "owner", setting: { mergeAcrossSources: false }, origin: "test", status: "proposal" }],
    };
    const rules = parseRules(readYaml(DEFAULT_RULES), unconfirmed);
    const report = analyze(b, rules);
    const doc = renderQuestions(report, { replay: replay(b, rules) });
    const order = ["## First: must fix", "Cannot read properties of undefined", "## Q1.", "<details>", "## Not asked", "`P-order`", "## Unconfirmed rules", "`O-maybe-format`", "`O-maybe-per-source`"];
    const at = order.map((s) => doc.indexOf(s));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect(at).toEqual([...at].sort((x, y) => x - y));
    expect(report.questions).toHaveLength(1);
    expect(doc).toContain(report.questions[0]!.visibleText);

    const ja = renderQuestions(analyze(b, rules, { locale: "ja" }), { replay: replay(b, rules) });
    const jaOrder = ["## 先に：必ず直すもの", "Cannot read properties of undefined", "## Q1.", "<details>", "## 聞かなかったもの", "`P-order`", "## 未確定のルール"];
    const jaAt = jaOrder.map((s) => ja.indexOf(s));
    expect(jaAt.every((i) => i >= 0)).toBe(true);
    expect(jaAt).toEqual([...jaAt].sort((x, y) => x - y));
  });
});
