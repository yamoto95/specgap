import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { analyze, loadRules, parseRules } from "../src/index.ts";
import { ruleFilesOf } from "../src/run.ts";
import { DEFAULT_RULES, bundle, preset, returns, rule, rulesDoc } from "./helpers.ts";

const throwsTypeError = () =>
  bundle({ sources: [{ id: "s", inputs: [{}, {}], orig: [{ ok: 1 }, { ok: 1 }], alts: { alt1: [{ throws: "TypeError", msg: "x is not a function" }, { ok: 2 }] } }] });

describe("rule precedence", () => {
  it("a safety rule beats owner and preset rules that would ignore the record, whatever the file order", () => {
    const rules = parseRules(
      rulesDoc([rule("P-all", "preset", {}, "ignore"), rule("O-all", "owner", {}, "ignore")]),
      rulesDoc([rule("S-crash", "safety", { safety: ["runtime-error"] }, "escalate")]),
    );
    const report = analyze(throwsTypeError(), rules);
    const crash = report.records.find((r) => r.diffKind === "crash")!;
    expect(crash).toMatchObject({ action: "escalate", rule: "S-crash" });
    expect(report.escalations).toEqual([crash]);
    expect(report.records.find((r) => r.diffKind === "value-change")).toMatchObject({ action: "ignore", rule: "O-all" });
  });

  it("an owner rule beats a preset, and within a kind the first in file order wins", () => {
    const rules = parseRules(
      rulesDoc([rule("P-first", "preset", { diffKind: ["value-change"] }, "ignore"), rule("P-second", "preset", { diffKind: ["value-change"] }, "pin")]),
      rulesDoc([rule("O-pin", "owner", { diffKind: ["value-change"] }, "pin", { outputPath: "ok" })]),
    );
    const b = bundle({ sources: [returns("s", [1, { a: 1 }], { alt1: [2, { a: 2 }] })] });
    expect(analyze(b, rules).records.map((r) => [r.outputPath, r.rule])).toEqual([
      ["ok", "O-pin"],
      ["ok.a", "P-first"],
    ]);
  });

  it("a record no rule matches is asked", () => {
    expect(analyze(bundle({ sources: [returns("s", [1], { alt1: [2] })] }), parseRules()).records[0]).toMatchObject({ action: "ask", rule: null, guardTripped: [] });
  });

  it("scope keys are globs (fnmatch) and audience is a list", () => {
    const b = bundle({ sources: [returns("api", [{ total: 1, note: "a" }], { alt1: [{ total: 2, note: "b" }] }, { audience: "machine" })] });
    const actionOf = (scope: object) => analyze(b, parseRules(rulesDoc([rule("O", "owner", {}, "ignore", scope)]))).records.map((r) => r.action);
    expect(actionOf({ function: "f*", file: "src/*.ts", source: "a?i", channel: "return-*" })).toEqual(["ignore", "ignore"]);
    expect(actionOf({ outputPath: "ok.[nt]o*" })).toEqual(["ignore", "ignore"]);
    expect(actionOf({ outputPath: "ok.[!n]*" })).toEqual(["ask", "ignore"]);
    expect(actionOf({ audience: ["user"] })).toEqual(["ask", "ask"]);
    expect(actionOf({ audience: ["machine"] })).toEqual(["ignore", "ignore"]);
  });

  it("typeChanged in a matcher", () => {
    const b = bundle({ sources: [returns("s", [1, 1], { alt1: ["1", 2] })] });
    const rs = analyze(b, parseRules(rulesDoc([rule("O", "owner", { typeChanged: true }, "pin")]))).records;
    expect(rs.map((r) => r.action)).toEqual(["pin", "ask"]);
  });
});

describe("rule files", () => {
  it("rejects a safety rule that does not escalate, so nothing can lower the floor", () => {
    expect(() => parseRules(rulesDoc([rule("S-x", "safety", { safety: ["crash"] }, "ignore")]))).toThrow(/escalate/);
  });

  it("rejects unknown keys, unknown diff kinds and duplicate ids", () => {
    expect(() => parseRules(rulesDoc([rule("P", "preset", { diffKinds: ["value-change"] }, "ignore")]))).toThrow();
    expect(() => parseRules(rulesDoc([rule("P", "preset", { diffKind: ["value-changed"] }, "ignore")]))).toThrow();
    expect(() => parseRules(rulesDoc([rule("P", "preset", {}, "ignore")]), rulesDoc([rule("P", "owner", {}, "pin")]))).toThrow(/duplicate/);
  });

  it("loads the opt-in presets, the defaults and then the owner's file; owner rules and policies take precedence", () => {
    const dir = mkdtempSync(join(tmpdir(), "specgap-rules-"));
    const owner = join(dir, "owner.yml");
    writeFileSync(
      owner,
      stringify({
        rules: [rule("O-format", "owner", { diffKind: ["number-format-only"] }, "pin")],
        policies: [{ id: "O-per-source", statement: "per source", kind: "owner", setting: { mergeAcrossSources: false }, origin: "test", status: "active" }],
      }),
    );
    expect(loadRules(DEFAULT_RULES).mergeAcrossSources).toBe(false);
    const defaults = loadRules(preset("merge-across-sources"), DEFAULT_RULES);
    const both = loadRules(preset("merge-across-sources"), DEFAULT_RULES, owner);
    expect(defaults.mergeAcrossSources).toBe(true);
    expect(both.mergeAcrossSources).toBe(false);
    const b = bundle({ sources: [returns("s", ["23"], { alt1: ["23.0"] })] });
    expect(analyze(b, defaults).records[0]!.rule).toBe("P-number-format");
    expect(analyze(b, both).records[0]!.rule).toBe("O-format");
  });

  it("ships no proposal, and reports one an owner file holds", () => {
    const b = bundle({ sources: [returns("s", [1], { alt1: [2] })] });
    const of = (rules: ReturnType<typeof loadRules>) => analyze(b, rules).proposals.rules.map((r) => r.id);
    expect(of(loadRules(...ruleFilesOf(tmpdir(), { presets: ["order-capped-exception", "merge-across-sources"] })))).toEqual([]);
    expect(of(parseRules({ rules: [{ ...rule("O-maybe", "owner", {}, "ignore"), status: "proposal" }] }))).toEqual(["O-maybe"]);
  });

  it("puts the opt-in presets before the defaults, in the order the config names them", () => {
    expect(ruleFilesOf(tmpdir(), { presets: ["merge-across-sources", "order-capped-exception"] })).toEqual([preset("merge-across-sources"), preset("order-capped-exception"), DEFAULT_RULES]);
  });
});

describe("guards", () => {
  const errors = (orig: string[], alts: Record<string, string[]>) => ({
    id: "s",
    inputs: orig.map(() => ({})),
    orig: orig.map((msg) => ({ throws: "Error", msg })),
    alts: Object.fromEntries(Object.entries(alts).map(([a, ms]) => [a, ms.map((msg) => ({ throws: "Error", msg }))])),
  });

  it("error-template-collapse: wording two different original messages the same way keeps P-error-wording from firing", () => {
    const b = bundle({
      sources: [
        errors(["名前が空です", '型が違います（実際: "x"）'], {
          alt1: ["値が必要です: undefined", '値が必要です: "x"'],
          alt2: ["項目がありません", '型が不正です: "x"'],
        }),
      ],
    });
    const report = analyze(b, loadRules(DEFAULT_RULES));
    expect(report.records.map((r) => [r.alt, r.diffKind, r.action, r.guardTripped])).toEqual([
      ["alt1", "error-wording-only", "ask", ["error-template-collapse"]],
      ["alt1", "error-wording-only", "ask", ["error-template-collapse"]],
      ["alt2", "error-wording-only", "ignore", []],
      ["alt2", "error-wording-only", "ignore", []],
    ]);
    expect(report.guardTrips).toEqual([{ rule: "P-error-wording", guard: "error-template-collapse", records: 2 }]);
  });

  it("error-template-collapse: a literal touching a Japanese letter is part of the wording (Python's Unicode \\b)", () => {
    // "値はnullです" and "値はtrueです" are two original wordings; the alternative says "X: <value>" for both.
    const b = bundle({ sources: [errors(["値はnullです", "値はtrueです"], { alt1: ["X: null", "X: true"] })] });
    expect(analyze(b, loadRules(DEFAULT_RULES)).records.map((r) => r.action)).toEqual(["ask", "ask"]);
  });

  // in0 and in1 are at the cap (3 items, the longest list the original returns); in2 is below it.
  // alt1 reorders at the cap, swaps an item at the cap, and reorders below it; alt2 only reorders at the cap.
  const capped = () =>
    bundle({
      sources: [
        returns(
          "s",
          [["a", "b", "c"], ["a", "b", "d"], ["x", "y"]],
          { alt1: [["c", "b", "a"], ["a", "b", "e"], ["y", "x"]], alt2: [["b", "a", "c"], ["a", "b", "d"], ["x", "y"]] },
          { audience: "machine" },
        ),
      ],
    });
  const pOrder = rule("P-order", "preset", { diffKind: ["ordering-only"], unlessGuard: ["truncation-membership"] }, "ignore");
  const ordering = (rules: ReturnType<typeof parseRules>) =>
    analyze(capped(), rules)
      .records.filter((r) => r.diffKind === "ordering-only")
      .map((r) => [r.alt, r.input, r.action, r.rule, r.guardTripped]);

  it("truncation-membership: reordering a list at the cap is asked when the same alternative changes membership at the cap", () => {
    expect(ordering(parseRules(rulesDoc([pOrder])))).toEqual([
      ["alt1", "s#0", "ask", null, ["truncation-membership"]],
      ["alt1", "s#2", "ignore", "P-order", []],
      ["alt2", "s#0", "ignore", "P-order", []],
    ]);
  });

  it("alt-changes-capped-membership: the opt-in ordering exception asks whatever the length of this list", () => {
    // Without it, the defaults ask only where this list is at its cap, as the guard of P-order alone does.
    expect(ordering(loadRules(DEFAULT_RULES))).toEqual([
      ["alt1", "s#0", "ask", null, ["truncation-membership"]],
      ["alt1", "s#2", "ignore", "P-order", []],
      ["alt2", "s#0", "ignore", "P-order", []],
    ]);
    expect(ordering(loadRules(preset("order-capped-exception"), DEFAULT_RULES))).toEqual([
      ["alt1", "s#0", "ask", "P-order-capped-exception", []],
      ["alt1", "s#2", "ask", "P-order-capped-exception", []],
      ["alt2", "s#0", "ignore", "P-order", []],
    ]);
  });

  it("a guard key requires every listed guard to hold", () => {
    const both = rule("P-both", "preset", { guard: ["alt-changes-capped-membership", "truncation-membership"] }, "pin");
    expect(ordering(parseRules(rulesDoc([both])))).toEqual([
      ["alt1", "s#0", "pin", "P-both", []],
      ["alt1", "s#2", "ask", null, []],
      ["alt2", "s#0", "ask", null, []],
    ]);
  });
});
