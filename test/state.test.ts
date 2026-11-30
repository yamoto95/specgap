import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { staticConfig } from "../src/config.ts";
import { discover } from "../src/run.ts";
import { sweepRunDirs } from "../src/runner.ts";
import { ROOT } from "./helpers.ts";

// State a run reads or leaves before and after the pipeline: the config fields read from the file's
// text, the targets a diff selects, and the run directories a crash leaves behind.

const SHOP = join(ROOT, "examples/shop");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "specgap-state-"));
  dirs.push(d);
  return d;
};

describe("reading the config before running it", () => {
  it("reads targets and rules from a `satisfies` object and from defineConfig", () => {
    expect(staticConfig(join(SHOP, "specgap.config.ts"))).toEqual({ targets: { include: ["src/**/*.ts"], exclude: ["src/**/*.test.ts"] } });
    const d = tmp();
    writeFileSync(join(d, "specgap.config.ts"), `import { defineConfig } from "specgap";\nconst config = defineConfig({ rules: ["rules/owner.yml"], targets: { exclude: ["src/legacy/**"] }, inputs: [] });\nexport default config;\n`);
    expect(staticConfig(join(d, "specgap.config.ts"))).toEqual({ targets: { exclude: ["src/legacy/**"] }, rules: ["rules/owner.yml"] });
  });

  it("refuses targets it cannot read without running the file", () => {
    const d = tmp();
    writeFileSync(join(d, "specgap.config.ts"), `const dirs = ["src"];\nexport default { targets: { include: dirs.map((x) => x + "/**") }, inputs: [] };\n`);
    expect(() => staticConfig(join(d, "specgap.config.ts"))).toThrow(/targets: include must be a list of string literals/);
  });
});

describe("selecting targets from a diff", () => {
  it("drops files the config excludes before anything is generated, and says so", () => {
    const found = discover(SHOP, { kind: "patch", file: join(ROOT, "test/fixtures/ci/pr.diff") }, join(SHOP, "specgap.config.ts"));
    expect(found.targets.map((t) => t.id)).toEqual(["src/orders.ts#topSellers", "src/pricing.ts#discountedCents"]);
    expect(found.skipped).toEqual([{ file: "inputs/discount-grid.ts", reason: "excluded by specgap.config targets" }]);
  });
});

describe("run directories a crash left behind", () => {
  it("removes those whose owner process is gone, and keeps a live run's", () => {
    const state = tmp();
    const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
    const make = (name: string, owner?: number, ageMs = 0) => {
      const d = join(state, name);
      mkdirSync(join(d, "hits"), { recursive: true });
      if (owner !== undefined) writeFileSync(join(d, "owner.pid"), String(owner));
      const t = (Date.now() - ageMs) / 1000;
      utimesSync(d, t, t);
      return d;
    };
    const crashed = make("run-crashed", dead);
    const live = make("run-live", process.pid);
    const oldOrphan = make("run-old", undefined, 60 * 60_000);
    const newOrphan = make("run-new");
    mkdirSync(join(state, "report"));
    expect(sweepRunDirs(state).sort()).toEqual([crashed, oldOrphan].sort());
    expect([live, newOrphan, join(state, "report")].every(existsSync)).toBe(true);
  });
});
