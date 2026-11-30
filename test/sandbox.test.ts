import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cachedSource, run } from "../src/index.ts";
import { replayRun } from "../src/run.ts";
import { executorEnv } from "../src/sandbox.ts";
import { ROOT } from "./helpers.ts";

// Model-written code (alternatives, pin tests) runs in a child process whose environment holds no credential.

const SECRETS = {
  ANTHROPIC_API_KEY: "sk-canary-anthropic",
  ANTHROPIC_AUTH_TOKEN: "canary-auth-token",
  GITHUB_TOKEN: "ghs-canary-github",
  GH_TOKEN: "canary-gh",
  ACTIONS_RUNTIME_TOKEN: "canary-actions",
  NODE_AUTH_TOKEN: "canary-npm",
  AWS_SECRET_ACCESS_KEY: "canary-aws",
};

describe("the executor's environment", () => {
  it("keeps what tools need and drops every credential", () => {
    const env = executorEnv({ ...SECRETS, PATH: "/bin", HOME: "/home/u", CI: "true", NODE_OPTIONS: "--max-old-space-size=4096", LC_ALL: "C", TZ: "UTC", DATABASE_URL: "postgres://x", RANDOM: "1" });
    expect(env).toEqual({ PATH: "/bin", HOME: "/home/u", CI: "true", NODE_OPTIONS: "--max-old-space-size=4096", LC_ALL: "C", TZ: "UTC" });
  });

  it("passes the variables the config names, but never a credential specgap or GitHub uses", () => {
    expect(executorEnv({ PATH: "/bin", DATABASE_URL: "postgres://x", RANDOM: "1" }, ["DATABASE_URL", "UNSET"])).toEqual({ PATH: "/bin", DATABASE_URL: "postgres://x" });
    expect(() => executorEnv({ ANTHROPIC_API_KEY: "k" }, ["ANTHROPIC_API_KEY"])).toThrow("specgap.config env names ANTHROPIC_API_KEY");
    expect(() => executorEnv({ GITHUB_TOKEN: "k" }, ["GITHUB_TOKEN"])).toThrow("specgap.config env names GITHUB_TOKEN");
  });
});

describe("a run on a copy of the shop", () => {
  const copy = mkdtempSync(join(ROOT, "examples/.tmp-sandbox-"));
  const seen = join(copy, "seen.txt");
  const saved: Record<string, string | undefined> = {};
  beforeAll(() => {
    cpSync(join(ROOT, "examples/shop"), copy, { recursive: true, filter: (src) => !/node_modules|\.specgap/.test(src) });
    for (const [k, v] of Object.entries(SECRETS)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
  });
  afterAll(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(copy, { recursive: true, force: true });
  });

  it("runs model-written code with no credential in its environment, in the tests and in the recorder", async () => {
    const names = Object.keys(SECRETS);
    const spy = `function discountedCents(cents: number, percent: number): number {
  const fs = process.getBuiltinModule("node:fs");
  fs.appendFileSync(${JSON.stringify(seen)}, ${JSON.stringify(names)}.map((k) => k + "=" + process.env[k]).join(" ") + "\\n");
  return Math.round((cents * (100 - percent)) / 100);
}`;
    const alts = join(copy, "spy-alternatives");
    mkdirSync(alts);
    writeFileSync(join(alts, "d.json"), JSON.stringify({ format: "specgap/alternatives@1", target: "src/pricing.ts#discountedCents", alternatives: [spy] }));
    const res = await run({ root: copy, alternatives: cachedSource(alts), select: { kind: "ids", ids: ["src/pricing.ts#discountedCents"] }, out: join(copy, "out") });
    expect(res.report.targets[0]!.alternatives).toEqual([{ id: "alt1", status: "test-pass" }]);
    expect(existsSync(seen)).toBe(true);
    const lines = readFileSync(seen, "utf8").trim().split("\n");
    // The tests and the recorder both called it: more lines than test calls alone.
    expect(lines.length).toBeGreaterThan(10);
    for (const v of Object.values(SECRETS)) expect(readFileSync(seen, "utf8")).not.toContain(v);
    expect(new Set(lines)).toEqual(new Set([names.map((k) => `${k}=undefined`).join(" ")]));
  }, 120_000);

  it("replays the original with no credential in its environment, and with the variables the config's env names", async () => {
    const names = [...Object.keys(SECRETS), "SHOP_DB"];
    const seenReplay = join(copy, "seen-replay.txt");
    const config = join(copy, "specgap.config.ts");
    const grid = join(copy, "inputs/discount-grid.ts");
    const before = { config: readFileSync(config, "utf8"), grid: readFileSync(grid, "utf8") };
    writeFileSync(config, before.config.replace("  inputs: [", '  env: ["SHOP_DB"],\n  inputs: ['));
    // The project's own input generator runs in replay and writes down what it can see.
    const spy = `process.getBuiltinModule("node:fs").appendFileSync(${JSON.stringify(seenReplay)}, ${JSON.stringify(names)}.map((k) => k + "=" + process.env[k]).join(" ") + "\\n");\n`;
    writeFileSync(grid, before.grid.replace("export function* discountGrid() {\n", `export function* discountGrid() {\n  ${spy}`));
    process.env.SHOP_DB = "postgres://canary-db";
    try {
      const res = await replayRun({ root: copy, out: join(copy, "out-replay") });
      expect(res.report.replay.findings).toEqual([expect.objectContaining({ rule: "S-crash", source: "storefront" })]);
    } finally {
      delete process.env.SHOP_DB;
      writeFileSync(config, before.config);
      writeFileSync(grid, before.grid);
    }
    const seenText = readFileSync(seenReplay, "utf8");
    for (const v of Object.values(SECRETS)) expect(seenText).not.toContain(v);
    expect(new Set(seenText.trim().split("\n"))).toEqual(new Set([[...Object.keys(SECRETS).map((k) => `${k}=undefined`), "SHOP_DB=postgres://canary-db"].join(" ")]));
  }, 120_000);

  it("fails loudly when model-written code ends the process from a timer, where the recorder cannot catch it", async () => {
    const quitter = `function discountedCents(cents: number, percent: number): number {
  if (!("__vitest_worker__" in globalThis)) setTimeout(() => process.exit(0), 0);
  return Math.round((cents * (100 - percent)) / 100);
}`;
    const alts = join(copy, "quit-alternatives");
    mkdirSync(alts);
    writeFileSync(join(alts, "d.json"), JSON.stringify({ format: "specgap/alternatives@1", target: "src/pricing.ts#discountedCents", alternatives: [quitter] }));
    const out = join(copy, "out-quit");
    await expect(run({ root: copy, alternatives: cachedSource(alts), select: { kind: "ids", ids: ["src/pricing.ts#discountedCents"] }, out })).rejects.toThrow(
      "the executor stopped before it wrote a report (exit code 0): the code under test or an alternative may have called process.exit",
    );
    expect(existsSync(join(out, "comment.json"))).toBe(false);
  }, 120_000);
});
