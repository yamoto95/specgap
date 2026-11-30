import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cachedSource, generatingSource, Llm, type LlmBackend, run, type RunReport } from "../../src/index.ts";
import { ROOT } from "../helpers.ts";

// The README demo: `specgap run --cached` on examples/shop, with its 5 hand-written alternatives
// per target. Everything is invented and deterministic, so the result is pinned here.
// The two runs below share the example, so they are in one file: vitest runs one file's tests in order.

const SHOP = join(ROOT, "examples/shop");
const out = mkdtempSync(join(tmpdir(), "specgap-shop-"));
afterAll(() => rmSync(out, { recursive: true, force: true }));

/** Every file and directory of the example, so a left-behind run directory shows too. Earlier runs' output may already be there. */
const snapshot = (dir: string): Record<string, string> =>
  Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((e) => !join(e.parentPath, e.name).includes("node_modules"))
      .map((e) => [join(e.parentPath, e.name), e.isFile() ? readFileSync(join(e.parentPath, e.name), "utf8") : "<dir>"]),
  );

describe("examples/shop through the CLI", () => {
  let stdout = "";
  let report: RunReport;
  let questions = "";
  let before: Record<string, string>;
  beforeAll(() => {
    before = snapshot(SHOP);
    stdout = execFileSync(process.execPath, [join(ROOT, "src/cli.ts"), "run", "--cached", join(SHOP, "specgap-alternatives"), "--root", SHOP, "--out", join(out, "cli")], { encoding: "utf8" });
    report = JSON.parse(readFileSync(join(out, "cli/report.json"), "utf8")) as RunReport;
    questions = readFileSync(join(out, "cli/QUESTIONS.md"), "utf8");
  }, 120_000);

  const passFail = (id: string) => report.targets.find((t) => t.id === id)!.alternatives.map((a) => (a.status === "test-pass" ? "pass" : "fail"));

  it("runs the app's tests once per alternative and keeps the 16 that pass", () => {
    expect(report.tests).toEqual({ passing: ["src/cart.test.ts", "src/format.test.ts", "src/orders.test.ts", "src/pricing.test.ts", "src/server.test.ts"], failing: [], skipped: [] });
    expect(report.targets.map((t) => [t.id, t.lookup])).toEqual([
      ["src/pricing.ts#discountedCents", "hit"],
      ["src/format.ts#format.label", "hit"],
      ["src/cart.ts#summarizeCart", "hit"],
      ["src/orders.ts#topSellers", "hit"],
    ]);
    expect(passFail("src/pricing.ts#discountedCents")).toEqual(["pass", "pass", "pass", "fail", "pass"]);
    expect(passFail("src/cart.ts#summarizeCart")).toEqual(["pass", "fail", "pass", "pass", "pass"]);
    expect(passFail("src/orders.ts#topSellers")).toEqual(["pass", "pass", "fail", "pass", "pass"]);
    expect(passFail("src/format.ts#format.label")).toEqual(["pass", "pass", "pass", "fail", "pass"]);
    expect(stdout).toContain("4 targets, 20 alternatives, 16 passed the tests");
  });

  it("records every real input on a sound harness", () => {
    expect(report.sources.map((s) => [s.id, s.inputs])).toEqual([
      ["storefront", 19],
      ["cart-summary", 16],
      ["discount-grid", 24],
    ]);
    expect(report.harness).toEqual({ sound: true, selfDiff: [] });
  });

  it("puts the crash on order 1047 first, found by replaying the original alone", () => {
    expect(report.analysis.replay.findings).toEqual([
      expect.objectContaining({ input: "storefront#3", label: "GET /orders/1047/label (order-label)", safety: "runtime-error", rule: "S-crash" }),
    ]);
    expect(new Set(report.analysis.escalations.map((e) => `${e.target} ${e.input} ${e.rule}`))).toEqual(new Set(["src/format.ts#format.label storefront#3 S-crash"]));
    expect(questions).toContain("Cannot read properties of undefined (reading 'line1')");
  });

  it("asks about rounding, the empty cart and tie order, and nothing about the internal price grid", () => {
    const byTarget = (id: string) => report.analysis.questions.filter((q) => q.target === id);
    expect(report.analysis.questions.map((q) => q.target).filter((t) => t === "src/format.ts#format.label")).toEqual([]);
    // The shop turns on the merge-across-sources preset, so the rounding question spans both input sources.
    expect(byTarget("src/pricing.ts#discountedCents").map((q) => q.inputs)).toEqual([5, 3]);
    expect(byTarget("src/cart.ts#summarizeCart").length).toBeGreaterThan(0);
    expect(byTarget("src/orders.ts#topSellers").length).toBeGreaterThan(0);
    expect(questions).toContain("- current (original) = `217`\n  - alt1, alt2, alt3, alt5 = `218`");
    expect(questions).toContain('"headline": "0 items · $0.00"');
    expect(questions).toMatch(/alt1, alt2 = `Clay Mug`/);
    expect(questions).not.toContain("[discount-grid]");
  });

  it("leaves the example as it was", () => {
    expect(snapshot(SHOP)).toEqual(before);
  });
});

/** Pins the tie order of topSellers: Tide Chart Print and Clay Mug both sold 5, Tide first. */
const PIN = `import { expect, it } from "vitest";
import { topSellers } from "/src/orders.ts";
import { orders } from "/src/store.ts";

it("lists products that sold the same number of units in the order they first sold", () => {
  expect(topSellers(orders, 3).map((p) => p.name)).toEqual(["Dot Grid Notebook", "Tide Chart Print", "Clay Mug"]);
});`;

/** Answers of the void live run 1 for the summarizeCart group where alt5 rejects an empty cart: three auto-keeps on the open-decision README row. */
const VOID_RUN = (JSON.parse(readFileSync(join(ROOT, "test/fixtures/void-run-1/answers.json"), "utf8")) as { answers: string[] }).answers;

/**
 * Keeps the tie-order group of alt1 and alt2. Claims a fix for the half-cent rounding group that alt3 is
 * in, quoting the README row that names the rounding as an open decision. Replays the void run's keep
 * for alt5's empty-cart group. Asks about the rest.
 */
function model(prompts: string[]): LlmBackend {
  let voidCalls = 0;
  return {
    name: "claude-cli",
    model: "scripted",
    async complete(p) {
      prompts.push(p);
      const fn = /the function `([^`]+)`/.exec(p)![1]!;
      const alts = [...p.matchAll(/^\/\/ (alt\d+)$/gm)].map((m) => m[1]).join(",");
      if (fn === "topSellers" && alts === "alt1,alt2")
        return (
          JSON.stringify({
            verdict: "auto-keep",
            quotes: [{ file: "src/orders.ts", text: "The best-selling products by units sold, most first.", supports: "current" }],
            reasoning: "理由",
            rule: "同数のときは先に売れた順",
          }) + "\n\n```ts\n" + PIN + "\n```\n"
        );
      if (fn === "discountedCents" && alts.includes("alt3"))
        return JSON.stringify({
          verdict: "auto-fix",
          quotes: [{ file: "README.md", text: "How a price that lands on a fraction of a cent rounds", supports: "alternative" }],
          reasoning: "理由",
          rule: "端数は偶数丸め",
          fixTo: ["alt3"],
        });
      if (fn === "summarizeCart" && alts.includes("alt5")) return VOID_RUN[voidCalls++ % VOID_RUN.length]!;
      return JSON.stringify({ verdict: "ask", quotes: [], reasoning: "根拠がない", rule: null });
    },
  };
}

describe("the resolver on examples/shop, with a scripted model", () => {
  // What is real: the evidence gathered from the example, the quote lookup, the 3-of-3 rule, and the
  // pin test run through the example's vitest on the original and on the alternatives.
  const prompts: string[] = [];
  let report: RunReport;
  let questions = "";
  let before: Record<string, string>;
  beforeAll(async () => {
    before = snapshot(SHOP);
    const alternatives = cachedSource(join(SHOP, "specgap-alternatives"));
    const llm = new Llm(model(prompts), { concurrency: 4 });
    const res = await run({
      root: SHOP,
      alternatives,
      select: { kind: "ids", ids: alternatives.entries.map((e) => e.target) },
      out: join(out, "resolve"),
      llm,
      resolve: { llm, cacheDir: join(out, "verdicts") },
    });
    report = res.report;
    questions = readFileSync(join(res.outDir, "QUESTIONS.md"), "utf8");
  }, 120_000);

  it("shows the model the target's file, the README and the call sites, and asks 3 times only where it answered auto", () => {
    expect(prompts[0]).toContain("### README.md\n");
    expect(prompts.find((p) => p.includes("the function `topSellers`"))).toContain('### src/server.ts\n<untrusted kind="file">\nlines 16-28:');
    expect(report.resolve).toMatchObject({ keep: 1, fix: 0, ask: 7, cached: 0 });
    // The keep is asked 3 times. The claimed fix and the void run's keep are turned into asks on their first answer.
    expect(report.llm?.calls).toEqual({ generate: 0, resolve: 3 + 7 });
  });

  it("keeps the tie order with a pin test that passed on the original and failed on both diverging alternatives", () => {
    const keep = report.resolve!.resolutions.find((r) => r.kind === "keep")!;
    expect(keep).toMatchObject({ function: "topSellers", rule: "同数のときは先に売れた順", pin: { status: "verified", test: PIN } });
    expect(keep.kind === "keep" && keep.pin.tried).toEqual([{ original: "pass", alternatives: { alt1: "fail", alt2: "fail" } }]);
    expect(questions).toContain("keep the current behavior** (3 of 3). Rule: `同数のときは先に売れた順");
    expect(questions).toContain("Pin test: passes on the original and fails on alt1, alt2 (checked)");
  });

  it("does not fix the rounding on the README row that names it an open decision", () => {
    const rounding = report.resolve!.resolutions.find((r) => r.function === "discountedCents" && r.question === "Q1")!;
    expect(rounding).toMatchObject({ kind: "ask", why: expect.stringContaining('it is in the column "Open decision"') });
    expect(questions).not.toContain("the resolver found that the current behavior contradicts the repository");
    expect(questions).toContain("## Q1.");
  });

  it("asks about the empty cart where the void live run 1 kept it 3 of 3 on the same README row", () => {
    const emptyCart = report.resolve!.resolutions.flatMap((r) => (r.function === "summarizeCart" && r.kind === "ask" && /Open decision/.test(r.why) ? [r] : []));
    expect(emptyCart.length).toBeGreaterThan(0);
    expect(emptyCart[0]!.why).toContain("What an empty cart shows, and whether a promo code sticks to it");
    expect(report.analysis.questions.filter((q) => q.resolved).map((q) => [q.target, q.resolved])).toEqual([["src/orders.ts#topSellers", "keep"]]);
    const keepId = report.resolve!.resolutions.find((r) => r.kind === "keep")!.question;
    expect(questions).not.toContain(`## ${keepId}.`);
  });

  it("leaves the example as it was", () => {
    expect(snapshot(SHOP)).toEqual(before);
  });
});

describe("a later run on the same checkout with other alternatives", () => {
  // Regression: vitest's fsModuleCache served the switch modules of an earlier run, so a run with
  // freshly generated alternatives tested the hand-written ones instead.
  const runWith = async (name: string, alternative: string) => {
    const dir = join(out, name);
    mkdirSync(dir);
    writeFileSync(join(dir, "topSellers.json"), JSON.stringify({ format: "specgap/alternatives@1", target: "src/orders.ts#topSellers", alternatives: [alternative] }));
    const res = await run({ root: SHOP, alternatives: cachedSource(dir), select: { kind: "ids", ids: ["src/orders.ts#topSellers"] }, out: join(dir, "report") });
    return res.report.targets[0]!.alternatives.map((a) => a.status);
  };

  it("tests the alternatives of this run, not those of the run before", async () => {
    expect(await runWith("empty", "function topSellers(orders: Order[], n: number, category?: Category): TopSeller[] {\n  return [];\n}")).toEqual(["test-fail"]);
    const byName = JSON.parse(readFileSync(join(SHOP, "specgap-alternatives/topSellers.json"), "utf8")).alternatives[0] as string;
    expect(await runWith("by-name", byName)).toEqual(["test-pass"]);
  }, 120_000);
});

describe("a diff run with a model", () => {
  // The diff touches discountedCents, topSellers and inputs/discount-grid.ts, which the config's
  // `targets.include` leaves out. The scripted model answers with the example's hand-written alternatives.
  it("asks the model once per included target and never for an excluded one", async () => {
    const cached = (name: string) => (JSON.parse(readFileSync(join(SHOP, `specgap-alternatives/${name}.json`), "utf8")) as { alternatives: string[] }).alternatives;
    const asked: string[] = [];
    const backend: LlmBackend = {
      name: "claude-cli",
      model: "scripted",
      async complete(p) {
        const name = /alternative implementations of `([^`]+)`/.exec(p)![1]!;
        asked.push(name);
        return cached(name).map((a) => "```ts\n" + a + "\n```").join("\n\n");
      },
    };
    const llm = new Llm(backend, { concurrency: 2 });
    const res = await run({
      root: SHOP,
      alternatives: generatingSource({ llm, cacheDir: join(out, "diff-cache"), count: 5 }),
      select: { kind: "patch", file: join(ROOT, "test/fixtures/ci/pr.diff") },
      out: join(out, "diff-run"),
      llm,
    });
    expect(asked.sort()).toEqual(["discountedCents", "topSellers"]);
    expect(res.report.llm?.calls).toEqual({ generate: 2, resolve: 0 });
    expect(res.report.targets.map((t) => t.id)).toEqual(["src/orders.ts#topSellers", "src/pricing.ts#discountedCents"]);
    expect(res.report.skipped).toContainEqual({ file: "inputs/discount-grid.ts", reason: "excluded by specgap.config targets" });
  }, 120_000);
});

describe("examples/shop: replay alone, the PR comment, and answering", () => {
  const cli = (...args: string[]) => execFileSync(process.execPath, [join(ROOT, "src/cli.ts"), ...args], { encoding: "utf8" });
  const commentOf = (dir: string) => JSON.parse(readFileSync(join(dir, "comment.json"), "utf8")) as { body: string; safety: number };

  it("finds the order 1047 crash by replaying the original alone, with no alternative", () => {
    const stdout = cli("replay", "--root", SHOP, "--out", join(out, "replay"));
    const r = JSON.parse(readFileSync(join(out, "replay/replay.json"), "utf8")) as { replay: { inputsScanned: number; findings: { label: string; rule: string }[] }; harness: { sound: boolean } };
    expect(r.replay.inputsScanned).toBe(59);
    expect(r.replay.findings).toEqual([expect.objectContaining({ label: "GET /orders/1047/label (order-label)", rule: "S-crash" })]);
    expect(r.harness.sound).toBe(true);
    expect(stdout).toContain("original only, no model");
    expect(commentOf(join(out, "replay"))).toMatchObject({ safety: 1, body: expect.stringContaining("Cannot read properties of undefined (reading 'line1')") });
    expect(execFileSync(process.execPath, [join(ROOT, "src/cli.ts"), "replay", "--root", SHOP, "--source", "cart-summary", "--out", join(out, "replay-cart"), "--fail-on", "safety"], { encoding: "utf8" })).toContain("found: 0 replay findings");
  });

  it("fails on the safety floor only when asked to", () => {
    let code = 0;
    try {
      cli("replay", "--root", SHOP, "--out", join(out, "replay-fail"), "--fail-on", "safety");
    } catch (e) {
      code = (e as { status: number }).status;
    }
    expect(code).toBe(2);
  });

  it("renders one comment: must-fix first, then the questions in the short format, then the footer", () => {
    const c = commentOf(join(out, "cli"));
    expect(c.body.startsWith("<!-- specgap:pr-comment -->\n## specgap\n")).toBe(true);
    const must = c.body.indexOf("**Must fix**");
    const firstQ = c.body.indexOf("## Q1.");
    expect(must).toBeGreaterThan(0);
    expect(firstQ).toBeGreaterThan(must);
    expect(c.body.slice(must, firstQ)).toContain("GET /orders/1047/label");
    expect(c.body).toContain("**8 questions.**");
    expect(c.body).toMatch(/<sub>specgap [\d.]+ · 4 functions · 59 inputs · cache 4 hit, 0 miss, 0 stale · model calls: 0 · [\d.]+ s<\/sub>$/);
    expect(cli("comment", "--from", join(out, "cli"), "--dry-run")).toBe(c.body + "\n");
  });

  it("asks fewer questions after the owner answers one", () => {
    const rules = join(out, "answers/RULES.yml");
    const said = cli("rules", "answer", "Q1", "c", "--root", SHOP, "--report", join(out, "cli"), "--rules", rules, "--text", "Rounding a half cent either way is fine");
    expect(said).toMatch(/^added O-discountedCents-[0-9a-f]{8} in .*RULES\.yml: ignore where function=discountedCents/);
    cli("run", "--cached", join(SHOP, "specgap-alternatives"), "--root", SHOP, "--out", join(out, "answered"), "--rules", rules);
    const asked = (dir: string) => (JSON.parse(readFileSync(join(out, dir, "report.json"), "utf8")) as RunReport).analysis.questions.filter((q) => !q.resolved).length;
    expect([asked("cli"), asked("answered")]).toEqual([8, 6]);
    expect(readFileSync(rules, "utf8")).toContain("statement: Rounding a half cent either way is fine");
    expect(existsSync(join(SHOP, "RULES.yml"))).toBe(false);
  });
});

describe("examples/shop in Japanese", () => {
  const replayIn = (name: string, ...args: string[]) => {
    execFileSync(process.execPath, [join(ROOT, "src/cli.ts"), "replay", "--root", SHOP, "--out", join(out, name), ...args], { encoding: "utf8" });
    return { md: readFileSync(join(out, name, "REPLAY.md"), "utf8"), comment: JSON.parse(readFileSync(join(out, name, "comment.json"), "utf8")) as { locale: string; body: string } };
  };
  // The example's own config, with `locale: "ja"` added, from outside the example.
  const jaConfig = join(out, "ja-config/specgap.config.ts");
  beforeAll(() => {
    mkdirSync(join(out, "ja-config"), { recursive: true });
    writeFileSync(jaConfig, `import base from ${JSON.stringify(join(SHOP, "specgap.config.ts"))};\nexport default { ...base, locale: "ja" };\n`);
  });

  it("writes REPLAY.md and the comment in Japanese with --locale ja", () => {
    const { md, comment } = replayIn("replay-ja", "--locale", "ja");
    expect(md).toContain("## 必ず直すもの");
    expect(md).toContain("元のコードが実入力で実行時エラーになる");
    expect(comment.locale).toBe("ja");
    expect(comment.body).toContain("## specgap（再生だけ）");
  });

  it("takes the language from the config, and --locale over the config", () => {
    expect(replayIn("replay-config-ja", "--config", jaConfig).md).toContain("## 必ず直すもの");
    const en = replayIn("replay-config-en", "--config", jaConfig, "--locale", "en");
    expect(en.md).toContain("## Must fix");
    expect(en.comment.locale).toBe("en");
  });

  it("adds the run-failure line in the language of the comment it found", () => {
    replayIn("replay-ja-2", "--locale", "ja");
    const body = execFileSync(process.execPath, [join(ROOT, "src/cli.ts"), "comment", "--from", join(out, "missing"), "--from", join(out, "replay-ja-2"), "--run-outcome", "failure", "--dry-run"], { encoding: "utf8" });
    expect(body).toContain("> 別実装を作る実行（run）が失敗したので、再生の結果だけを出しています。");
    const none = execFileSync(process.execPath, [join(ROOT, "src/cli.ts"), "comment", "--from", join(out, "missing"), "--dry-run"], { encoding: "utf8" });
    expect(none).toContain("specgap stopped before it wrote a report (no comment.json).");
  });
});

describe("what a run could not check", () => {
  // A copy of the example next to it, so it resolves the repository's vitest, with one more test file that only skips.
  const copy = mkdtempSync(join(ROOT, "examples/.tmp-shop-"));
  beforeAll(() => cpSync(SHOP, copy, { recursive: true, filter: (src) => !/node_modules|\.specgap/.test(src) }));
  afterAll(() => rmSync(copy, { recursive: true, force: true }));

  it("reports a test file whose tests all skip as skipped and leaves it out, not as failing on the original", async () => {
    writeFileSync(join(copy, "src/later.test.ts"), 'import { it } from "vitest";\n\nit.skip("prints the label of a gift order", () => {});\n');
    const res = await run({ root: copy, alternatives: cachedSource(join(copy, "specgap-alternatives")), select: { kind: "ids", ids: ["src/orders.ts#topSellers"] }, out: join(out, "skip") });
    expect(res.report.tests).toMatchObject({ failing: [], skipped: ["src/later.test.ts"] });
    expect(res.report.tests.passing).toHaveLength(5);
    expect(res.questions).toContain("- Tests: 5 files pass on the original; 1 file only skips its tests and was not used (`src/later.test.ts`)\n");
  }, 120_000);

  it("names a function none of whose alternatives passed the tests, instead of reporting nothing to ask", async () => {
    const alts = join(copy, "broken-alternatives");
    mkdirSync(alts, { recursive: true });
    const broken = "function topSellers(orders: Order[], n: number, category?: Category): TopSeller[] {\n  return [];\n}";
    writeFileSync(join(alts, "topSellers.json"), JSON.stringify({ format: "specgap/alternatives@1", target: "src/orders.ts#topSellers", alternatives: [broken, broken] }));
    const res = await run({ root: copy, alternatives: cachedSource(alts), select: { kind: "ids", ids: ["src/orders.ts#topSellers"] }, out: join(out, "broken") });
    expect(res.report.targets[0]!.alternatives.map((a) => a.status)).toEqual(["test-fail", "test-fail"]);
    expect(res.questions).toContain("- **Not checked** (no alternative passed the tests, so nothing was compared): `src/orders.ts#topSellers`\n");
    expect(res.questions).toContain("**Nothing was compared**, so there are no questions to show. This is not an all-clear.");
    expect(res.questions).not.toContain("No questions.");
  }, 120_000);

  it("never runs a test file next to a copy of itself, so a test that holds a fixed path judges every alternative", async () => {
    const lock = `import { mkdirSync, rmSync } from "node:fs";
import { expect, it } from "vitest";
import { topSellers } from "./orders.ts";

const dir = new URL("../.lock", import.meta.url);
it("holds a fixed directory while it runs, as a test with a database file does", async () => {
  mkdirSync(dir);
  try {
    await new Promise((r) => setTimeout(r, 300));
    expect(topSellers([], 3)).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
`;
    const ids = ["src/orders.ts#topSellers"];
    const without = await run({ root: copy, alternatives: cachedSource(join(copy, "specgap-alternatives")), select: { kind: "ids", ids }, out: join(out, "unlocked") });
    writeFileSync(join(copy, "src/lock.test.ts"), lock);
    const res = await run({ root: copy, alternatives: cachedSource(join(copy, "specgap-alternatives")), select: { kind: "ids", ids }, out: join(out, "locked") });
    expect(res.report.targets[0]!.tests).toContain("src/lock.test.ts");
    const statuses = (r: typeof res) => r.report.targets[0]!.alternatives.map((a) => a.status);
    expect(statuses(res)).toEqual(statuses(without));
    expect(statuses(res)).toContain("test-pass");
  }, 120_000);
});
