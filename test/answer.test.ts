import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { answerRule, writeRule } from "../src/answer.ts";
import { analyze, loadRules, parseRules } from "../src/index.ts";
import { DEFAULT_RULES } from "../src/run.ts";
import { bundle, returns } from "./helpers.ts";

// Answering a question writes the rule of the chosen option into the owner's rules file. The next
// analysis with that file asks nothing in the rule's scope.

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "specgap-answer-"));
  dirs.push(d);
  return d;
};

const b = () => bundle({ targets: ["f", "g"], sources: [returns("sf", [1], { alt1: [2] }), returns("sg", [10], { alt1: [11] }, { target: "g", entry: { kind: "function", target: "src/t.ts#g" as never } })] });
/** The shape `rules answer` reads from report.json. */
const reportOf = (a: ReturnType<typeof analyze>) => ({
  analysis: { questions: a.questions.map((q) => ({ id: q.id, title: q.title, target: a.asked.groups.find((g) => g.id === q.group)!.target, options: q.options })) },
});

describe("answering a question", () => {
  it("writes the option's rule with the owner's sentence, origin and date, and the next analysis stops asking", () => {
    const before = analyze(b(), parseRules());
    expect(before.questions.map((q) => q.id)).toEqual(["Q1", "Q2"]);
    const file = join(tmp(), "RULES.yml");
    const rule = answerRule(reportOf(before), { question: "Q1", letter: "c", text: "f はどの値を返してもよい", date: "2026-11-29" });
    expect(rule).toMatchObject({ kind: "owner", status: "active", action: "ignore", statement: "f はどの値を返してもよい" });
    expect(rule.id).toMatch(/^O-f-[0-9a-f]{8}$/);
    expect(rule.origin).toContain("answer (c) to Q1");
    expect(rule.origin).toContain("2026-11-29");
    expect(writeRule(file, rule)).toBe("added");
    const after = analyze(b(), loadRules(DEFAULT_RULES, file));
    expect(after.questions.map((q) => after.asked.groups.find((g) => g.id === q.group)!.function)).toEqual(["g"]);
  });

  it("replaces its own entry when the same question is answered again, and keeps the owner's comments and rules", () => {
    const file = join(tmp(), "RULES.yml");
    writeFileSync(file, "# my rules\nrules:\n  - id: O-mine\n    statement: 手で書いたルール\n    scope: {function: h}\n    kind: owner\n    matcher: {diffKind: [ordering-only]}\n    action: ignore\n    origin: 本人\n    status: active\n");
    const report = reportOf(analyze(b(), parseRules()));
    expect(writeRule(file, answerRule(report, { question: "Q1", letter: "c", date: "2026-11-29" }))).toBe("added");
    expect(writeRule(file, answerRule(report, { question: "Q1", letter: "a", date: "2026-11-30" }))).toBe("replaced");
    const text = readFileSync(file, "utf8");
    expect(text.startsWith("# my rules\n")).toBe(true);
    const rules = loadRules(file).rules;
    expect(rules.map((r) => [r.id.replace(/[0-9a-f]{8}$/, "…"), r.action])).toEqual([["O-mine", "ignore"], ["O-f-…", "pin"]]);
  });

  it("names the questions the report has when the id is wrong", () => {
    expect(() => answerRule(reportOf(analyze(b(), parseRules())), { question: "Q9", letter: "a", date: "2026-11-29" })).toThrow("no question Q9 in the report; it has Q1, Q2");
  });
});
