import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { spliceFile, type TargetId } from "../src/index.ts";

const dir = mkdtempSync(join(tmpdir(), "specgap-switch-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const g = globalThis as { __SPECGAP?: Record<string, number>; __SPECGAP_SEEN?: Set<string> };
afterEach(() => {
  delete g.__SPECGAP;
  delete g.__SPECGAP_SEEN;
});

/** Splices `alts` (target name -> blocks) into `src`, writes the switch module and imports it. */
async function load(file: string, src: string, alts: Record<string, string[]>) {
  const s = spliceFile(file, src, Object.entries(alts).map(([name, blocks]) => ({ id: `${file}#${name}` as TargetId, name, blocks })));
  const path = join(dir, `${n++}-${file}`);
  writeFileSync(path, s.text);
  return { mod: (await import(pathToFileURL(path).href)) as Record<string, (...a: unknown[]) => unknown> & Record<string, unknown>, results: s.results };
}
const select = (id: string, k: number) => (g.__SPECGAP = { [id]: k });

const SRC = `let calls = 0;
export function total(xs) { calls++; return xs.reduce((a, b) => a + b, 0); }
export const label = (n) => (n === 0 ? "empty" : n + " items");
export const fmt = { unit: "$", price(c) { return this.unit + (c / 100).toFixed(2); } };
export class Shop { constructor() { this.tag = "!"; } greet(n) { return n + this.tag; } }
function hidden(x) { return x * 2; }
export const useHidden = (x) => hidden(x) + 1;
export const callCount = () => calls;
`;

describe("the switch module", () => {
  it("runs the original by default and alternative k when the run selects it, for every kind of target", async () => {
    const { mod } = await load("shop.mjs", SRC, {
      total: ["function total(xs) { calls++; return Math.max(0, ...xs); }"],
      label: ["function label(n) { return n === 0 ? 'Your cart is empty' : n + ' items'; }"],
      "fmt.price": ["function price(c) { return this.unit + Math.round(c / 100); }"],
      "Shop.greet": ["function greet(n) { return this.tag + n; }"],
      hidden: ["function hidden(x) { return x * 3; }"],
    });
    const shop = new (mod.Shop as unknown as new () => { greet(n: string): string })();
    const now = () => [mod.total!([1, 2]), mod.label!(0), (mod.fmt as unknown as { price(c: number): string }).price(250), shop.greet("hi"), mod.useHidden!(1)];
    expect(now()).toEqual([3, "empty", "$2.50", "hi!", 3]);
    for (const [id, want] of [
      ["shop.mjs#total", [2, "empty", "$2.50", "hi!", 3]],
      ["shop.mjs#label", [3, "Your cart is empty", "$2.50", "hi!", 3]],
      ["shop.mjs#fmt.price", [3, "empty", "$3", "hi!", 3]],
      ["shop.mjs#Shop.greet", [3, "empty", "$2.50", "!hi", 3]],
      ["shop.mjs#hidden", [3, "empty", "$2.50", "hi!", 4]],
    ] as const) {
      select(id, 1);
      expect(now(), id).toEqual(want);
    }
  });

  it("keeps each variant in the original's scope: module state is shared, helpers in a block stay local", async () => {
    const { mod } = await load("state.mjs", SRC, { total: ["const sum = (xs) => xs.reduce((a, b) => a + b, 0);\nfunction total(xs) { calls += 10; return sum(xs) * 10; }"] });
    mod.total!([1]);
    select("state.mjs#total", 1);
    expect(mod.total!([1, 2])).toBe(30);
    expect(mod.callCount!()).toBe(11);
    expect(mod.sum).toBeUndefined();
  });

  it("records which targets were called, and exposes non-exported targets for direct calls", async () => {
    const { mod } = await load("seen.mjs", SRC, { hidden: ["function hidden(x) { return -x; }"], label: ["function label(n) { return ''; }"] });
    g.__SPECGAP_SEEN = new Set();
    mod.useHidden!(2);
    expect([...g.__SPECGAP_SEEN]).toEqual(["seen.mjs#hidden"]);
    expect(mod.__specgap_hidden!(4)).toBe(8);
  });

  it("reports a block it cannot splice and keeps the other alternatives' numbers", async () => {
    const { mod, results } = await load("bad.mjs", SRC, { label: ["function other() {}", "function label( {", "function label(n) { return 'third'; }"] });
    expect(results.get("bad.mjs#label" as TargetId)).toEqual([
      { ok: false, error: "has no `function label(...) { ... }`" },
      { ok: false, error: expect.stringMatching(/^does not parse: /) },
      { ok: true },
    ]);
    select("bad.mjs#label", 3);
    expect(mod.label!(1)).toBe("third");
  });

  it("splices TypeScript with typed alternatives, an expression-bodied arrow and an async function", async () => {
    const ts = `export const double = (x: number): number => x * 2;\nexport async function later(x: number): Promise<number> { return x; }\n`;
    const { mod } = await load("typed.ts", ts, { double: ["function double(x: number): number { return x + x + 1; }"], later: ["async function later(x: number): Promise<number> { return -x; }"] });
    expect([mod.double!(2), await mod.later!(5)]).toEqual([4, 5]);
    g.__SPECGAP = { "typed.ts#double": 1, "typed.ts#later": 1 };
    expect([mod.double!(2), await mod.later!(5)]).toEqual([5, -5]);
  });
});
