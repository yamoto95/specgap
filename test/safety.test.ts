import { describe, expect, it } from "vitest";
import { detectSafety, loadRules, parseRules, replay } from "../src/index.ts";
import { DEFAULT_RULES, bundle, rule, rulesDoc } from "./helpers.ts";

const kind = (o: object) => detectSafety(o as never)?.kind ?? null;

describe("detectSafety", () => {
  it("raises crashes, timeouts and prototype pollution", () => {
    expect(kind({ crash: true })).toBe("crash");
    expect(kind({ timeout: true })).toBe("timeout");
    expect(detectSafety({ ok: 1, polluted: ["Object.prototype.x"] })).toEqual({ kind: "pollution", message: "Object.prototype.x" });
  });

  it("raises runtime error classes whatever the message, and V8 runtime text whatever the class", () => {
    expect(kind({ throws: "RangeError", msg: "too big" })).toBe("runtime-error");
    expect(kind({ throws: "AppError", msg: "Maximum call stack size exceeded" })).toBe("runtime-error");
    expect(kind({ throws: "AppError", msg: "not found" })).toBe(null);
  });

  it("raises V8 runtime text in any HTTP status's error or message field", () => {
    expect(kind({ ok: { status: 404, message: "foo is not defined" } })).toBe("runtime-error");
    expect(kind({ ok: { status: 200, error: "x is not iterable" } })).toBe("runtime-error");
    expect(kind({ ok: { status: 404, error: "no such page" } })).toBe(null);
  });

  it("reads the HTTP adapter's body: its text, or its error and message fields", () => {
    expect(kind({ ok: { status: 500, body: { error: "Cannot read properties of undefined (reading 'city')" } } })).toBe("runtime-error");
    expect(kind({ ok: { status: 500, body: "TypeError: x is not a function\n    at f (/app/a.js:1:2)" } })).toBe("runtime-error");
    expect(kind({ ok: { status: 404, body: { error: "no such order" } } })).toBe(null);
    expect(kind({ ok: { status: 200, body: { message: "Cannot read properties of null (reading 'a')" } } })).toBe("runtime-error");
  });

  it("raises a stack frame leaked by a 5xx, and only by a 5xx", () => {
    const stack = "Error: db down\n    at query (/app/db.js:10:5)";
    expect(kind({ ok: { status: 503, error: stack } })).toBe("runtime-error");
    expect(kind({ ok: { status: 500, message: "boom at /app/db.js:10:5" } })).toBe("runtime-error");
    expect(kind({ ok: { status: 400, error: stack } })).toBe(null);
    expect(kind({ ok: { status: 500, error: "サーバーが混み合っています" } })).toBe(null);
  });

  it("raises a failing CLI that prints V8 runtime text, or one that ends on an uncaught exception", () => {
    expect(kind({ ok: { exit: 2, error: "Cannot read properties of null (reading 'a')" } })).toBe("runtime-error");
    expect(kind({ ok: { exit: "uncaught", error: "boom" } })).toBe("runtime-error");
    expect(kind({ ok: { exit: 0, lines: ["x is not a function"] } })).toBe(null);
    expect(kind({ ok: { exit: 1, lines: ["2 problems found"] } })).toBe(null);
  });
});

describe("replay", () => {
  const b = () =>
    bundle({
      sources: [
        {
          id: "s",
          inputs: [{ labels: ["ok"] }, { labels: ["bad"] }, { labels: ["slow"] }, { labels: ["app error"] }],
          orig: [{ ok: 1 }, { throws: "TypeError", msg: "x is not a function" }, { timeout: true }, { ok: { status: 502, error: "upstream said no" } }],
          // Alternatives are never replayed, even when they crash.
          alts: { alt1: [{ crash: true }, { crash: true }, { crash: true }, { crash: true }] },
        },
      ],
    });

  it("checks the original's first run once per input and maps each event to the first safety rule for its kind", () => {
    const report = replay(b(), loadRules(DEFAULT_RULES));
    expect(report.inputsScanned).toBe(4);
    expect(report.findings).toEqual([
      { source: "s", input: "s#1", tier: "real", label: "bad", safety: "runtime-error", message: "TypeError: x is not a function", rule: "S-crash" },
      { source: "s", input: "s#2", tier: "real", label: "slow", safety: "timeout", message: "no output within the stall window", rule: "S-unbounded" },
    ]);
  });

  it("reports nothing for an event no safety rule covers", () => {
    const rules = parseRules(rulesDoc([rule("S-crash", "safety", { safety: ["crash", "runtime-error"] }, "escalate")]));
    expect(replay(b(), rules).findings.map((f) => f.input)).toEqual(["s#1"]);
  });
});
