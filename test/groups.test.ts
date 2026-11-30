import { describe, expect, it } from "vitest";
import { analyze, loadRules, parseRules } from "../src/index.ts";
import { DEFAULT_RULES, bundle, returns, rulesDoc } from "./helpers.ts";

const merge = (on: boolean) => ({ id: "M", statement: "merge", kind: "owner", setting: { mergeAcrossSources: on }, origin: "test", status: "active" });

describe("audience", () => {
  it("internal outputs make records but never a group or a question", () => {
    const report = analyze(bundle({ sources: [returns("s", [1], { alt1: [2] }, { audience: "internal" })] }), parseRules());
    expect(report.records.map((r) => [r.audience, r.action])).toEqual([["internal", "ask"]]);
    expect(report.signatureGroups).toEqual([]);
    expect(report.questions).toEqual([]);
    expect(report.internalOnly).toEqual([{ target: "src/t.ts#f", alt: "alt1" }]);
  });

  it("P-order never ignores ordering a person sees, and ignores it for a machine reader", () => {
    const at = (audience: "user" | "machine") => analyze(bundle({ sources: [returns("s", [[1, 2]], { alt1: [[2, 1]] }, { audience })] }), loadRules(DEFAULT_RULES));
    const user = at("user");
    expect(user.records[0]).toMatchObject({ diffKind: "ordering-only", action: "ask", rule: null });
    expect(user.questions).toHaveLength(1);
    const machine = at("machine");
    expect(machine.records[0]).toMatchObject({ diffKind: "ordering-only", action: "ignore", rule: "P-order" });
    expect(machine.questions).toEqual([]);
  });

  it("a channel audience overrides the source audience", () => {
    const http = { kind: "http" as const, route: "POST /x", captures: ["sent"] };
    const b = bundle({
      sources: [{ id: "h", entry: http, audience: "user", audienceByChannel: { "outbound-request": "internal" }, inputs: [{}], orig: [{ ok: { status: 200, sent: "a", body: "a" } }], alts: { alt1: [{ ok: { status: 200, sent: "b", body: "b" } }] } }],
    });
    const report = analyze(b, parseRules());
    expect(report.records.map((r) => [r.channel, r.audience])).toEqual([
      ["response-field", "user"],
      ["outbound-request", "internal"],
    ]);
    expect(report.questions.map((q) => q.changes)).toEqual([["response (body)"]]);
  });
});

describe("groups", () => {
  it("joins partitions at the same output path when one refines the other", () => {
    // in0: both alternatives agree against the original; in1: they also differ from each other.
    const report = analyze(bundle({ sources: [returns("s", [1, 1], { alt1: [2, 2], alt2: [2, 3] })] }), parseRules());
    expect(report.signatureGroups).toHaveLength(2);
    expect(report.groups).toHaveLength(1);
    expect(report.groups[0]!.partitions).toEqual([
      [["orig"], ["alt1"], ["alt2"]],
      [["orig"], ["alt1", "alt2"]],
    ]);
    expect(report.questions[0]!.partitions.map((p) => p.inputs)).toEqual([1, 1]);
  });

  it("joins different paths only when the partition is the same", () => {
    const same = analyze(bundle({ sources: [returns("s", [{ a: 1, b: 1 }], { alt1: [{ a: 2, b: 2 }] })] }), parseRules());
    expect(same.groups.map((g) => g.outputPaths)).toEqual([["ok.a", "ok.b"]]);
    // ok.a splits orig | alt1,alt2 and ok.b splits orig | alt1 | alt2: a refinement, but at another path.
    const nested = analyze(bundle({ sources: [returns("s", [{ a: 1, b: 1 }], { alt1: [{ a: 2, b: 2 }], alt2: [{ a: 2, b: 3 }] })] }), parseRules());
    expect(nested.groups.map((g) => g.outputPaths)).toEqual([["ok.a"], ["ok.b"]]);
  });

  it("never joins two targets", () => {
    const b = bundle({ targets: ["f", "g"], sources: [returns("s1", [1], { alt1: [2] }), returns("s2", [1], { alt1: [2] }, { target: "g" })] });
    expect(analyze(b, parseRules(rulesDoc([], [merge(true)]))).groups.map((g) => g.function)).toEqual(["f", "g"]);
  });

  it("merges the same split seen through two sources only when mergeAcrossSources is on", () => {
    const b = bundle({ sources: [returns("s1", [1], { alt1: [2] }), returns("s2", [5], { alt1: [6] })] });
    const apart = analyze(b, parseRules(rulesDoc([], [merge(false)])));
    expect(apart.groups.map((g) => g.sources)).toEqual([["s1"], ["s2"]]);
    expect(apart.questions).toHaveLength(2);
    const merged = analyze(b, parseRules(rulesDoc([], [merge(true)])));
    expect(merged.groups.map((g) => g.sources)).toEqual([["s1", "s2"]]);
    expect(merged.questions).toHaveLength(1);
  });

  it("signature groups count records, inputs by tier and actions", () => {
    const b = bundle({ sources: [{ ...returns("s", [1, 1, 1], { alt1: [2, 2, 2] }), inputs: [{ tier: "real" }, { tier: "real" }, { tier: "test" }] }] });
    expect(analyze(b, parseRules()).signatureGroups).toEqual([
      expect.objectContaining({ records: 3, inputs: ["s#0", "s#1", "s#2"], real: 2, test: 1, alts: ["alt1"], actions: { "ask:-": 3 }, status: "asked" }),
    ]);
  });
});
