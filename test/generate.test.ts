import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { promptHash } from "../src/generate.ts";
import { findTargets, generatingSource, generationPrompt, Llm, type LlmBackend, parseAlternatives, readCacheDir, type ChangedTarget } from "../src/index.ts";
import { ROOT } from "./helpers.ts";

// Generation through a scripted backend: what the prompt holds, how answers are read, and when the cache saves a call.

const SHOP = join(ROOT, "examples/shop");
const target = (id: string): ChangedTarget => findTargets(SHOP, [id]).targets[0]!;
const fenced = (blocks: string[]) => blocks.map((b) => "```ts\n" + b + "\n```").join("\n\n");
const five = (name: string) => fenced(Array.from({ length: 5 }, (_, i) => `function ${name}(orders, n) {\n  return [${i}];\n}`));

function scripted(answer: (prompt: string) => string, model = "claude-fable-5-2") {
  const prompts: string[] = [];
  const backend: LlmBackend = { name: "anthropic-api", model, complete: async (p) => (prompts.push(p), answer(p)) };
  return { llm: new Llm(backend, { concurrency: 4 }), prompts };
}

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "specgap-gen-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("generation prompt", () => {
  it("asks for all alternatives in one prompt, from the masked declaration and the types it names, without the body", () => {
    const p = generationPrompt(target("src/orders.ts#topSellers"), 5);
    expect(p).toContain("Write 5 independent alternative implementations of `topSellers`");
    expect(p).toContain("Output ONLY 5 ```ts code blocks");
    expect(p).toContain("The best-selling products by units sold, most first.");
    expect(p).toContain("{ /* body removed */ }");
    expect(p).toContain("export interface Order {");
    expect(p).not.toContain(".sort((a, b) => b.sold - a.sold)");
    expect(p).toContain("although the original is an arrow function");
  });

  it("shows the imported helpers it calls without their bodies, so their shape need not be guessed", () => {
    const p = generationPrompt(target("src/cart.ts#summarizeCart"), 5);
    expect(p).toContain("export const format = {\n  price(cents: number): string { /* body removed */ },");
    expect(p).toContain("/** The price after a percent discount, in whole cents. */\nexport const discountedCents = (cents: number, percent: number): number => { /* body removed */ };");
    expect(p).not.toContain("format.price(totalCents)");
    expect(p).not.toContain("Math.round");
  });

  it("packs the types that only the imported helpers name", () => {
    // summarizeCart never names Product or Order; productBySku returns a Product and format.label takes an Order.
    const t = target("src/cart.ts#summarizeCart");
    expect(t.context.types.some((x) => x.startsWith("export interface Product {"))).toBe(true);
    expect(t.context.types.some((x) => x.startsWith("export interface Order {"))).toBe(true);
    expect(generationPrompt(t, 5)).toContain("export interface Product {");
  });

  it("asks for a method as a plain function named after it", () => {
    const p = generationPrompt(target("src/format.ts#format.label"), 5);
    expect(p).toContain("`format.label` is a method of `format`");
    expect(p).toContain("`function label(...) { ... }`");
    expect(p).not.toContain("order.address.line1");
  });

  it("fences code that holds backticks with a longer fence, so an example in a comment cannot end the fence", () => {
    const t = target("src/orders.ts#topSellers");
    const signature = "/**\n Example:\n```ts\ntopSellers(orders, 3)\n```\n*/\nexport function topSellers(orders: Order[], n: number) { /* body removed */ }";
    const p = generationPrompt({ ...t, context: { ...t.context, signature } }, 5);
    expect(p).toContain("````ts\n" + signature + "\n````");
  });

  it("writes the same prompt as before for code without backticks, so the alternatives already cached stay valid", () => {
    // The cache keys generated alternatives by this hash. A change here makes every cached answer stale.
    expect(promptHash("m", generationPrompt(target("src/orders.ts#topSellers"), 5))).toBe("d2f4ae8f0a05fd8817a854c7649adb732a843cbbd65a513c298d11716b51515a");
    expect(promptHash("m", generationPrompt(target("src/cart.ts#summarizeCart"), 5))).toBe("2a5ef69aa27f91db163c0271f59b96bf7be7bed926f1c65c4ccb3e8eba57b4f7");
    expect(promptHash("m", generationPrompt(target("src/format.ts#format.label"), 5))).toBe("f8bf888ab70d22cd4c680cff41623f22e508b1d269adc677f67eab57f5d0a5dc");
  });
});

describe("reading the answer", () => {
  it("takes one fenced block per alternative and ignores the prose around them", () => {
    const r = parseAlternatives(`Here they are.\n\n${five("topSellers")}\n\nThat is all.`, "topSellers", 5);
    expect(r.blocks).toHaveLength(5);
    expect(r.blocks[2]).toBe("function topSellers(orders, n) {\n  return [2];\n}");
    expect(r.problems).toEqual([]);
  });

  it("names what it dropped or found missing", () => {
    const r = parseAlternatives(fenced(["function topSellers() {}", "const x = 1;", "function topSellers() { return 2; }"]), "topSellers", 5);
    expect(r.blocks).toEqual(["function topSellers() {}", "function topSellers() { return 2; }"]);
    expect(r.problems).toEqual(["block 2 declares no `function topSellers(...)`, so it was dropped", "asked for 5 alternatives, got 2 usable blocks"]);
  });

  it("keeps a block whole when a line of its code holds backticks, as a string literal can", () => {
    const a = 'function fence(s) {\n  return "```\\n" + s + "\\n```";\n}';
    const b = 'function fence(s) {\n  return ["```", s, "```"].join("\\n");\n}';
    expect(parseAlternatives(fenced([a, b]), "fence", 2)).toEqual({ blocks: [a, b], problems: [] });
  });

  it("reads a block fenced with more backticks, which a shorter fence line inside it cannot close", () => {
    const a = "function fence(s) {\n  /*\n```ts\n  example\n```\n  */\n  return s;\n}";
    expect(parseAlternatives("````ts\n" + a + "\n````", "fence", 1)).toEqual({ blocks: [a], problems: [] });
  });

  it("reports an answer with no code block at all", () => {
    expect(parseAlternatives("I cannot help with that.", "topSellers", 5)).toEqual({ blocks: [], problems: [expect.stringContaining("no code block")] });
  });
});

describe("generating with the cache", () => {
  const t = target("src/orders.ts#topSellers");

  it("writes what it generated, and a second run with the same function body makes no call", async () => {
    const cache = tmp();
    const first = scripted(() => five("topSellers"));
    const a = await generatingSource({ llm: first.llm, cacheDir: cache }).forTarget(t);
    expect(a).toMatchObject({ lookup: "miss", blocks: expect.any(Array), generated: { model: "claude-fable-5-2", problems: [] } });
    expect(a.blocks).toHaveLength(5);
    expect(first.prompts).toHaveLength(1);
    expect(readCacheDir(cache)).toEqual([expect.objectContaining({ target: t.id, hash: t.hash, model: "claude-fable-5-2", alternatives: a.blocks })]);

    const second = scripted(() => "never asked");
    const b = await generatingSource({ llm: second.llm, cacheDir: cache }).forTarget(t);
    expect(b).toMatchObject({ lookup: "hit", blocks: a.blocks });
    expect(second.prompts).toEqual([]);
  });

  it("asks again when the function changed or another model wrote the entry, and replaces the entry", async () => {
    const cache = tmp();
    await generatingSource({ llm: scripted(() => five("topSellers")).llm, cacheDir: cache }).forTarget(t);
    const changed = scripted(() => fenced(["function topSellers() { return []; }"]));
    const c = await generatingSource({ llm: changed.llm, cacheDir: cache }).forTarget({ ...t, hash: "0".repeat(64) });
    expect(c).toMatchObject({ lookup: "stale", blocks: ["function topSellers() { return []; }"] });
    expect(changed.prompts).toHaveLength(1);
    const other = scripted(() => five("topSellers"), "claude-opus-5-5");
    expect((await generatingSource({ llm: other.llm, cacheDir: cache }).forTarget({ ...t, hash: "0".repeat(64) })).lookup).toBe("stale");
    expect(readdirSync(cache).filter((f) => f.endsWith(".json"))).toHaveLength(1);
    expect(readCacheDir(cache)[0]).toMatchObject({ model: "claude-opus-5-5" });
  });

  it("asks again when what the model was shown changed although the function did not: a type it uses, or the count", async () => {
    const cache = tmp();
    await generatingSource({ llm: scripted(() => five("topSellers")).llm, cacheDir: cache }).forTarget(t);
    // Another PR changed the Order type in types.ts and left topSellers as it was.
    const typesChanged = { ...t, context: { ...t.context, types: t.context.types.map((x) => x.replace("id: number;", "id: string;")) } };
    expect(typesChanged.context.types).not.toEqual(t.context.types);
    const again = scripted(() => five("topSellers"));
    expect((await generatingSource({ llm: again.llm, cacheDir: cache }).forTarget(typesChanged)).lookup).toBe("stale");
    expect(again.prompts).toHaveLength(1);
    const fewer = scripted(() => fenced(["function topSellers() { return []; }"]));
    expect((await generatingSource({ llm: fewer.llm, cacheDir: cache, count: 1 }).forTarget(typesChanged)).lookup).toBe("stale");
    expect(fewer.prompts).toHaveLength(1);
    const same = scripted(() => "never asked");
    expect((await generatingSource({ llm: same.llm, cacheDir: cache, count: 1 }).forTarget(typesChanged)).lookup).toBe("hit");
    expect(same.prompts).toEqual([]);
  });

  it("reports an unusable answer, caches nothing, and asks again next time", async () => {
    const cache = tmp();
    const bad = await generatingSource({ llm: scripted(() => "Sorry, no.").llm, cacheDir: cache }).forTarget(t);
    expect(bad).toMatchObject({ lookup: "miss", blocks: [], error: expect.stringContaining("no usable alternative") });
    expect(bad.generated?.problems).toEqual([expect.stringContaining("no code block")]);
    expect(readCacheDir(cache)).toEqual([]);
    const again = scripted(() => five("topSellers"));
    await generatingSource({ llm: again.llm, cacheDir: cache }).forTarget(t);
    expect(again.prompts).toHaveLength(1);
  });

  it("turns a failed call into a target error instead of failing the run", async () => {
    const backend: LlmBackend = { name: "claude-cli", model: "m", complete: () => Promise.reject(new Error("network down")) };
    const a = await generatingSource({ llm: new Llm(backend, { concurrency: 1 }), cacheDir: tmp() }).forTarget(t);
    expect(a).toMatchObject({ blocks: [], error: "generation failed: network down" });
  });
});
