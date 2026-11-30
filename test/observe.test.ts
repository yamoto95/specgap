import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import type { SourceConfig } from "../src/config.ts";
import { bundleTargets, type LoadedSource, loadSource, record } from "../src/observe.ts";
import { analyze, decode, loadRules, spliceFile, type Observation, type TargetId } from "../src/index.ts";
import { DEFAULT_RULES } from "./helpers.ts";

// The recorder, end to end below the CLI: a spliced module, sources loaded from config, every
// variant recorded, and the core's verdict on what was recorded.

const root = mkdtempSync(join(tmpdir(), "specgap-observe-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;

/** Writes `src` spliced with `alts` as m<n>.mjs and returns its file name. */
function module(src: string, alts: Record<string, string[]>): string {
  const file = `m${n++}.mjs`;
  writeFileSync(join(root, file), spliceFile(file, src, Object.entries(alts).map(([name, blocks]) => ({ id: `${file}#${name}` as TargetId, name, blocks }))).text);
  return file;
}
const importModule = (abs: string) => import(pathToFileURL(abs).href) as Promise<Record<string, unknown>>;

async function recordAll(configs: SourceConfig[], survivors: Record<string, number[]>, timeoutMs = 1000) {
  const sources: LoadedSource[] = [];
  for (const c of configs) sources.push(await loadSource(c, root, importModule));
  const rec = await record(sources, new Map(Object.entries(survivors) as [TargetId, number[]][]), timeoutMs);
  const changed = Object.keys(survivors).map((id) => ({ id: id as TargetId, file: id.split("#")[0]!, name: id.split("#")[1]! }));
  const bundle = { targets: bundleTargets(changed, sources), sources: sources.map((s) => s.source), inputs: sources.flatMap((s) => s.inputs), observations: rec.observations };
  return { rec, analysis: analyze(bundle, loadRules(DEFAULT_RULES)) };
}
const outOf = (obs: Observation[], variant: string, input = 0) =>
  decode(obs.find((o) => (o.variant.kind === "original" ? `orig${o.variant.run}` : o.variant.alt) === variant && o.input.endsWith(`#${input}`))!.out) as Record<string, unknown>;
const fn = (id: string, file: string, exp: string, rows: unknown[][], extra: Partial<SourceConfig> = {}): SourceConfig => ({
  id,
  entry: { kind: "function", file, export: exp },
  audience: "user",
  load: () => rows.map((args) => ({ args })),
  ...extra,
});

describe("record", () => {
  it("puts a built-in prototype back after an alternative patches it, and the core escalates the patch", async () => {
    const file = module("export function sum(xs) { return xs.reduce((a, b) => a + b, 0); }", {
      sum: ["function sum(xs) { Array.prototype.total = function () { return 0; }; return xs.reduce((a, b) => a + b, 0); }"],
    });
    const { rec, analysis } = await recordAll([fn("calc", file, "sum", [[[1, 2]]])], { [`${file}#sum`]: [1] });
    expect(outOf(rec.observations, "alt1")).toMatchObject({ ok: 3, polluted: ["total"] });
    expect("total" in []).toBe(false);
    expect(analysis.selfDiff).toEqual([]);
    expect(analysis.records.filter((r) => r.action === "escalate").map((r) => [r.alt, r.rule])).toEqual([["alt1", "S-pollution"]]);
  });

  it("runs the original again last, so state an alternative leaves behind shows as an unsound harness", async () => {
    const file = module("const seen = [];\nexport function visit(x) { return seen.length; }", {
      visit: ["function visit(x) { seen.push(x); return seen.length - 1; }"],
    });
    const { rec, analysis } = await recordAll([fn("visits", file, "visit", [["a"], ["b"]])], { [`${file}#visit`]: [1] });
    expect([outOf(rec.observations, "orig1").ok, outOf(rec.observations, "orig2").ok]).toEqual([0, 2]);
    expect(analysis.selfDiff).toEqual([
      { source: "visits", input: "visits#0" },
      { source: "visits", input: "visits#1" },
    ]);
  });

  it("leaves the selection of a run around it as it was, so specgap can record inside a spliced test", async () => {
    const file = module("export const id = (x) => x;", { id: ["function id(x) { return [x]; }"] });
    const g = globalThis as { __SPECGAP?: Record<string, number>; __SPECGAP_SEEN?: Set<string> };
    const outer = { select: { "src/outer.ts#f": 2 }, seen: new Set(["src/outer.ts#f"]) };
    g.__SPECGAP = outer.select;
    g.__SPECGAP_SEEN = outer.seen;
    try {
      const { rec } = await recordAll([fn("ids", file, "id", [[1]])], { [`${file}#id`]: [1] });
      expect(outOf(rec.observations, "alt1").ok).toEqual([1]);
      expect([g.__SPECGAP, g.__SPECGAP_SEEN]).toEqual([outer.select, outer.seen]);
      expect(g.__SPECGAP_SEEN).toBe(outer.seen);
    } finally {
      delete g.__SPECGAP;
      delete g.__SPECGAP_SEEN;
    }
  });

  it("runs a target's alternatives only on the sources whose inputs reached it", async () => {
    const file = module("export const rate = () => 2;\nexport const price = (x) => x * rate();\nexport const name = (x) => String(x);", {
      rate: ["function rate() { return 3; }"],
    });
    const { rec } = await recordAll([fn("prices", file, "price", [[5]]), fn("names", file, "name", [[5]])], { [`${file}#rate`]: [1] });
    expect([...rec.reach.get("prices" as never)!]).toEqual([`${file}#rate`]);
    expect(rec.observations.filter((o) => o.variant.kind === "alternative").map((o) => [o.source, decode(o.out)])).toEqual([["prices", { argsAfter: [5], ok: 15 }]]);
  });

  it("records thrown errors by class, compares them without their wording, and stops an unsettled promise", async () => {
    const file = module("export function parse(s) { if (!s) throw new TypeError('empty input'); return s.length; }\nexport async function wait(ms) { return ms; }", {
      parse: ["function parse(s) { if (!s) throw new TypeError('nothing to parse'); return s.length; }"],
      wait: ["function wait(ms) { return new Promise(() => {}); }"],
    });
    const { rec, analysis } = await recordAll([fn("parse", file, "parse", [[""]]), fn("wait", file, "wait", [[1]])], { [`${file}#parse`]: [1], [`${file}#wait`]: [1] }, 50);
    expect(outOf(rec.observations, "orig1")).toMatchObject({ throws: "TypeError", msg: "empty input" });
    expect(analysis.records.filter((r) => r.target === `${file}#parse`)).toEqual([]);
    const wait = rec.observations.find((o) => o.source === "wait" && o.variant.kind === "alternative")!;
    expect(decode(wait.out)).toEqual({ argsAfter: [1], timeout: true });
    expect(analysis.records.filter((r) => r.action === "escalate").map((r) => r.rule)).toEqual(["S-unbounded"]);
  });

  it("records an alternative that calls process.exit or process.abort as a crash, and the recorder lives on", async () => {
    const file = module("export function total(xs) { return xs.length; }", {
      total: ["function total(xs) { if (xs.length) process.exit(0); return 0; }", "async function total(xs) { await null; if (xs.length) process.abort(); return 0; }"],
    });
    const { rec, analysis } = await recordAll([fn("total", file, "total", [[[1, 2]]])], { [`${file}#total`]: [1, 2] });
    expect(outOf(rec.observations, "alt1")).toMatchObject({ crash: true, exit: "process.exit(0)" });
    expect(outOf(rec.observations, "alt2")).toMatchObject({ crash: true, exit: "process.abort()" });
    expect(outOf(rec.observations, "orig2")).toMatchObject({ ok: 2 });
    expect(analysis.records.filter((r) => r.action === "escalate").map((r) => r.rule)).toEqual(["S-crash", "S-crash"]);
  });

  it("replays HTTP requests through a handler and records status and parsed body", async () => {
    const file = module(
      `export function greet(name) { return "hi " + name; }
export async function handler(req) {
  const url = new URL(req.url);
  if (url.pathname === "/hello") return Response.json({ text: greet(url.searchParams.get("name")) });
  if (req.method === "POST") return new Response(String((await req.json()).n * 2), { headers: { "content-type": "text/plain" } });
  return new Response("not here", { status: 404 });
}`,
      { greet: ["function greet(name) { return 'hello ' + name; }"] },
    );
    const http: SourceConfig = {
      id: "web",
      entry: { kind: "http", route: "GET /hello", handler: () => importModule(join(root, file)).then((m) => m.handler as never) },
      audience: "user",
      load: () => [{ args: [{ path: "/hello?name=Ada" }] }, { args: [{ method: "POST", path: "/double", body: { n: 21 } }] }, { args: [{ path: "/missing" }] }],
    };
    const { rec, analysis } = await recordAll([http], { [`${file}#greet`]: [1] });
    expect([0, 1, 2].map((i) => outOf(rec.observations, "orig1", i))).toEqual([
      { ok: { body: { text: "hi Ada" }, status: 200 } },
      { ok: { body: "42", status: 200 } },
      { ok: { body: "not here", status: 404 } },
    ]);
    expect(rec.observations.find((o) => o.variant.kind === "alternative")!.input).toBe("web#0");
    expect(analysis.records.map((r) => [r.input, r.alt])).toEqual([["web#0", "alt1"]]);
  });
});
