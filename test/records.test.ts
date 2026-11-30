import { describe, expect, it } from "vitest";
import { analyze, parseRules } from "../src/index.ts";
import { bundle, returns } from "./helpers.ts";

// What a divergence record says about one leaf, driven through analyze() with no rules (everything is asked).

const recordsOf = (b: ReturnType<typeof bundle>) => analyze(b, parseRules()).records;
const only = (b: ReturnType<typeof bundle>) => {
  const rs = recordsOf(b);
  expect(rs).toHaveLength(1);
  return rs[0]!;
};

describe("diffKind", () => {
  it("number-format-only: numbers inside strings that read as the same float", () => {
    expect(only(bundle({ sources: [returns("s", ["23 dmg"], { alt1: ["23.0 dmg"] })] })).diffKind).toBe("number-format-only");
  });

  it("number-format-only: Unicode decimal digits are numbers, as Python's float() reads them", () => {
    expect(only(bundle({ sources: [returns("s", ["残り１２"], { alt1: ["残り12"] })] })).diffKind).toBe("number-format-only");
  });

  it("number-format-only: integers past double precision compare by their rounded value", () => {
    expect(only(bundle({ sources: [returns("s", ["id 12345678901234567890"], { alt1: ["id 12345678901234567891"] })] })).diffKind).toBe("number-format-only");
  });

  it("value-change: -0 and 0 are different numbers", () => {
    expect(only(bundle({ sources: [returns("s", ["-0"], { alt1: ["0"] })] })).diffKind).toBe("value-change");
  });

  it("number-format-only: string lists equal as multisets after reading numbers", () => {
    expect(only(bundle({ sources: [returns("s", [["1.50", "2"]], { alt1: [["2.0", "1.5"]] })] })).diffKind).toBe("number-format-only");
  });

  it("error-wording-only: the same thrown class with a different message", () => {
    const r = only(
      bundle({ sources: [{ id: "s", inputs: [{}], orig: [{ throws: "Error", msg: "x is missing" }], alts: { alt1: [{ throws: "Error", msg: "missing: x" }] } }] }),
    );
    expect(r).toMatchObject({ diffKind: "error-wording-only", channel: "thrown-error", outputPath: "msg" });
  });

  it("value-change: a different thrown class is not a wording difference", () => {
    const rs = recordsOf(
      bundle({ sources: [{ id: "s", inputs: [{}], orig: [{ throws: "Error", msg: "bad" }], alts: { alt1: [{ throws: "ValidationError", msg: "invalid" }] } }] }),
    );
    expect(rs.map((r) => [r.outputPath, r.diffKind])).toEqual([
      ["msg", "value-change"],
      ["throws", "value-change"],
    ]);
  });

  it("error-wording-only over HTTP: the same status of 400 or more with different error text", () => {
    const http = { kind: "http" as const, route: "POST /x", captures: [] };
    const r = only(bundle({ sources: [{ id: "h", entry: http, inputs: [{}], orig: [{ ok: { status: 400, error: "bad id" } }], alts: { alt1: [{ ok: { status: 400, error: "invalid id" } }] } }] }));
    expect(r).toMatchObject({ diffKind: "error-wording-only", channel: "response-field", outputPath: "ok.error" });
  });

  it("value-change on the http-status channel when the status itself changes", () => {
    const http = { kind: "http" as const, route: "POST /x", captures: [] };
    const r = only(bundle({ sources: [{ id: "h", entry: http, inputs: [{}], orig: [{ ok: { status: 400 } }], alts: { alt1: [{ ok: { status: 422 } }] } }] }));
    expect(r).toMatchObject({ diffKind: "value-change", channel: "http-status" });
  });

  it("ordering-only: the same items in another order", () => {
    expect(only(bundle({ sources: [returns("s", [[1, 2, 3]], { alt1: [[3, 1, 2]] })] }))).toMatchObject({ diffKind: "ordering-only", origLen: 3, altLen: 3 });
  });

  it("set-membership: a scalar list with different items", () => {
    expect(only(bundle({ sources: [returns("s", [["a", "b"]], { alt1: [["a", "c"]] })] })).diffKind).toBe("set-membership");
  });

  it("key-presence: a key only one side has", () => {
    expect(only(bundle({ sources: [returns("s", [{ a: 1, b: 2 }], { alt1: [{ a: 1 }] })] }))).toMatchObject({
      diffKind: "key-presence",
      outputPath: "ok.b",
      originalValue: "2",
      altValue: "<absent>",
    });
  });

  it("value-change: typeChanged follows JS types, so 1 and 1.5 are both numbers", () => {
    expect(only(bundle({ sources: [returns("s", [1], { alt1: ["1"] })] })).typeChanged).toBe(true);
    expect(only(bundle({ sources: [returns("s", [1], { alt1: [1.5] })] })).typeChanged).toBe(false);
  });

  it("crash: a missing alternative row", () => {
    expect(only(bundle({ sources: [{ ...returns("s", [1, 2], {}), alts: { alt1: [{ ok: 1 }, null] } }] }))).toMatchObject({
      diffKind: "crash",
      channel: "crash",
      safety: "crash",
      outputPath: "<whole>",
      altValue: "missing row",
    });
  });

  it("crash: only the alternative throws a runtime error class", () => {
    const r = only(bundle({ sources: [{ id: "s", inputs: [{}], orig: [{ ok: 1 }], alts: { alt1: [{ throws: "TypeError", msg: "x is not a function" }] } }] }));
    expect(r).toMatchObject({ diffKind: "crash", safety: "runtime-error", altValue: "TypeError: x is not a function" });
  });

  it("crash: only the original throws one; the safety kind is the original's", () => {
    const r = only(bundle({ sources: [{ id: "s", inputs: [{}], orig: [{ throws: "TypeError", msg: "boom" }], alts: { alt1: [{ ok: 1 }] } }] }));
    expect(r).toMatchObject({ diffKind: "crash", safety: "runtime-error", originalValue: "TypeError: boom" });
  });
});

describe("where a record sits", () => {
  it("argument-mutation: what the function did to its arguments", () => {
    const r = only(bundle({ sources: [{ id: "s", inputs: [{}], orig: [{ ok: 1, argsAfter: [[1]] }], alts: { alt1: [{ ok: 1, argsAfter: [[1, 2]] }] } }] }));
    expect(r).toMatchObject({ channel: "argument-mutation", concretePath: "argsAfter[0]" });
  });

  it("outbound-request: a captured field of an HTTP entry, with its channel audience", () => {
    const http = { kind: "http" as const, route: "POST /x", captures: ["sent"] };
    const r = only(
      bundle({
        sources: [
          { id: "h", entry: http, audienceByChannel: { "outbound-request": "machine" }, inputs: [{}], orig: [{ ok: { status: 200, sent: [{ q: "a" }] } }], alts: { alt1: [{ ok: { status: 200, sent: [{ q: "b" }] } }] } },
        ],
      }),
    );
    expect(r).toMatchObject({ channel: "outbound-request", audience: "machine", outputPath: "ok.sent[*].q", concretePath: "ok.sent[0].q" });
  });

  it("exit-code and stdout on a CLI entry", () => {
    const cli = { kind: "cli" as const, command: "check" };
    const rs = recordsOf(bundle({ sources: [{ id: "c", entry: cli, inputs: [{}], orig: [{ ok: { exit: 0, lines: ["ok"] } }], alts: { alt1: [{ ok: { exit: 1, lines: ["bad"] } }] } }] }));
    expect(rs.map((r) => [r.outputPath, r.channel])).toEqual([
      ["ok.exit", "exit-code"],
      ["ok.lines", "stdout"],
    ]);
  });

  it("keys that hold data become {*}: across inputs, many more keys than any one output has", () => {
    const outs = [{ a: 1 }, { b: 1 }, { c: 1 }, { d: 1 }];
    const rs = recordsOf(bundle({ sources: [returns("s", outs, { alt1: [{ a: 2 }, { b: 1 }, { c: 1 }, { d: 1 }] })] }));
    expect(rs.map((r) => [r.outputPath, r.concretePath])).toEqual([["ok.{*}", "ok.a"]]);
  });

  it("partition: variants grouped by equal output at the leaf, the original's class first", () => {
    const r = recordsOf(bundle({ sources: [returns("s", [1], { alt1: [1], alt2: [2], alt3: [2] })] }));
    expect(r.map((x) => x.alt)).toEqual(["alt2", "alt3"]);
    expect(r[0]!.partition).toEqual([
      ["orig", "alt1"],
      ["alt2", "alt3"],
    ]);
  });

  it("an alternative with the same output as the original leaves no record", () => {
    expect(recordsOf(bundle({ sources: [returns("s", [{ a: [1, 2] }], { alt1: [{ a: [1, 2] }] })] }))).toEqual([]);
  });

  it("selfDiff lists inputs where the original's second run differs", () => {
    const b = bundle({ sources: [{ ...returns("s", [1, 2], { alt1: [1, 2] }), orig2: [{ ok: 1 }, { ok: 3 }] }] });
    expect(analyze(b, parseRules()).selfDiff).toEqual([{ source: "s", input: "s#1" }]);
  });
});
