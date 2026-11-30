import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ROOT } from "./helpers.ts";

// What a user sees when they give the CLI something wrong: one line naming the problem, exit code 1.

const SHOP = join(ROOT, "examples/shop");
const dir = mkdtempSync(join(tmpdir(), "specgap-cli-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function cli(...args: string[]) {
  const r = spawnSync(process.execPath, [join(ROOT, "src/cli.ts"), ...args], { encoding: "utf8", env: { ...process.env, ANTHROPIC_API_KEY: "" } });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

const oneLine = (r: ReturnType<typeof cli>) => {
  expect(r.code).toBe(1);
  expect(r.stderr.trim().split("\n")).toHaveLength(1);
  expect(r.stderr).not.toMatch(/ZodError|\n\s+at /);
  return r.stderr.trim();
};

describe("CLI errors", () => {
  it("names a --cached directory that does not exist", () => {
    expect(oneLine(cli("run", "--root", SHOP, "--cached", join(dir, "nope")))).toBe(`specgap: ${join(dir, "nope")}: no such directory of cached alternatives`);
  });

  it("names the cache file that is not an entry, and the first thing wrong with it", () => {
    const bad = join(dir, "bad");
    mkdirSync(bad);
    writeFileSync(join(bad, "x.json"), JSON.stringify({ format: "specgap/alternatives@1", target: "src/a.ts#f", alternatives: [] }));
    expect(oneLine(cli("run", "--root", SHOP, "--cached", bad))).toBe(
      `specgap: ${join(bad, "x.json")} is not a specgap/alternatives@1 entry (alternatives: Too small: expected array to have >=1 items)`,
    );
  });

  it("names a flag value it does not accept", () => {
    expect(oneLine(cli("run", "--root", SHOP, "--targets", "src/cart.ts#summarizeCart", "--backend", "openai"))).toBe(
      "specgap: --backend is one of anthropic-api, claude-cli, not \"openai\"",
    );
    expect(oneLine(cli("run", "--root", SHOP, "--bogus"))).toMatch(/^specgap: Unknown option '--bogus'/);
  });

  it("names a flag the command does not take, and an answer that is not a, b or c", () => {
    expect(oneLine(cli("replay", "--root", SHOP, "--base", "main"))).toBe("specgap: replay does not take --base. See specgap help");
    expect(oneLine(cli("rules", "answer", "Q1", "d", "--root", SHOP))).toBe('specgap: the answer is a, b or c, not "d"');
  });

  it("prints the help with exit 0 for help, --help and -h, and with exit 1 when no command is given", () => {
    for (const args of [["help"], ["--help"], ["-h"], ["run", "--help"]]) {
      const r = cli(...args);
      expect([args, r.code, r.stderr]).toEqual([args, 0, ""]);
      expect(r.stdout).toContain("specgap replay [--root <dir>]");
    }
    expect(cli().code).toBe(1);
  });

  it("asks for targets before generating anything", () => {
    expect(oneLine(cli("run", "--root", SHOP))).toBe("specgap: run needs --base <ref>, --diff <file> or --targets <file#name,...> to know what to generate alternatives for");
  });
});

describe("a run that could not compare anything is not an all-clear", () => {
  let copy = "";
  beforeAll(() => {
    copy = mkdtempSync(join(ROOT, "examples/.tmp-cli-"));
  });
  afterAll(() => rmSync(copy, { recursive: true, force: true }));
  const comment = (out: string) => (JSON.parse(readFileSync(join(out, "comment.json"), "utf8")) as { body: string }).body;

  it("fails and says what it did not do when the API key is missing", () => {
    cpSync(SHOP, copy, { recursive: true, filter: (src) => !/node_modules|\.specgap/.test(src) });
    const out = join(copy, "out-nokey");
    const r = cli("run", "--root", copy, "--targets", "src/pricing.ts#discountedCents", "--cache", join(copy, "empty-cache"), "--out", out);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("the model stopped answering: no Anthropic credentials (set ANTHROPIC_API_KEY)");
    const body = comment(out);
    expect(body).not.toContain("No questions");
    expect(body).toContain("**Nothing was compared**");
    expect(body).toContain("`src/pricing.ts#discountedCents` (`generation failed: no Anthropic credentials (set ANTHROPIC_API_KEY)");
  }, 120_000);

  it("exits 3 when every alternative failed the tests, and the comment says that nothing was compared", () => {
    const alts = join(copy, "broken");
    mkdirSync(alts, { recursive: true });
    writeFileSync(join(alts, "t.json"), JSON.stringify({ format: "specgap/alternatives@1", target: "src/orders.ts#topSellers", alternatives: ["function topSellers(orders: Order[], n: number, category?: Category): TopSeller[] {\n  return [];\n}"] }));
    const out = join(copy, "out-broken");
    const r = cli("run", "--root", copy, "--cached", alts, "--out", out);
    expect(r.code).toBe(3);
    expect(comment(out)).toContain("**Nothing was compared**");
    expect(comment(out)).toContain("`src/orders.ts#topSellers` (no alternative passed the tests)");
  }, 120_000);

  it("marks a comment the run itself wrote when a step failed", () => {
    const body = cli("comment", "--from", join(copy, "out-broken"), "--run-outcome", "failure", "--dry-run").stdout;
    expect(body).toContain("> A specgap step failed, so this comment may be incomplete. The job log says why.");
  }, 120_000);
});

describe("a comment without real values", () => {
  let copy = "";
  beforeAll(() => {
    copy = mkdtempSync(join(ROOT, "examples/.tmp-redact-"));
  });
  afterAll(() => rmSync(copy, { recursive: true, force: true }));

  it("hides every input and output value in the comment when the config asks, and keeps them in QUESTIONS.md", () => {
    cpSync(SHOP, copy, { recursive: true, filter: (src) => !/node_modules|\.specgap/.test(src) });
    const config = join(copy, "specgap.config.ts");
    writeFileSync(config, readFileSync(config, "utf8").replace("  inputs: [", "  redactComment: true,\n  inputs: ["));
    const out = join(copy, "out");
    expect(cli("run", "--root", copy, "--cached", join(copy, "specgap-alternatives"), "--out", out).code).toBe(0);
    const body = (JSON.parse(readFileSync(join(out, "comment.json"), "utf8")) as { body: string }).body;
    const md = readFileSync(join(out, "QUESTIONS.md"), "utf8");
    // Real values the shop's inputs hold: an order id and label, a customer name, an error text.
    for (const v of ["1047", "Hana Wexley", "WELCOME15", "Cannot read properties"]) {
      expect(md).toContain(v);
      expect(body).not.toContain(v);
    }
    expect(body).toContain("Real input and output values are hidden in this comment");
    expect(body).toContain("## Q1.");
    expect(body).toContain("**Must fix**");
    // The artifact is shared, so no report names the machine's paths.
    for (const f of ["report.json", "comment.json", "QUESTIONS.md"]) expect(readFileSync(join(out, f), "utf8")).not.toContain(copy);
  }, 120_000);
});

describe("what the project's tests print", () => {
  let copy = "";
  beforeAll(() => {
    copy = mkdtempSync(join(ROOT, "examples/.tmp-quiet-"));
  });
  afterAll(() => rmSync(copy, { recursive: true, force: true }));

  it("stays out of the terminal, a child process that a test starts included", () => {
    cpSync(SHOP, copy, { recursive: true, filter: (src) => !/node_modules|\.specgap/.test(src) });
    const loud = `import { spawnSync } from "node:child_process";
import { it } from "vitest";
import { discountedCents } from "./pricing.ts";
it("prints from a child", () => {
  discountedCents(100, 10);
  spawnSync(process.execPath, ["-e", "console.log('LOUD-OUT'); console.error('LOUD-ERR')"], { stdio: "inherit" });
  process.stdout.write("LOUD-SELF\\n");
});
`;
    writeFileSync(join(copy, "src/loud.test.ts"), loud);
    const r = cli("run", "--root", copy, "--cached", join(copy, "specgap-alternatives"), "--targets", "src/pricing.ts#discountedCents", "--out", join(copy, "out"));
    expect(r.code).toBe(0);
    expect(r.stdout + r.stderr).not.toMatch(/LOUD-/);
  }, 120_000);
});
