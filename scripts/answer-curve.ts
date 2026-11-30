// The human-on-the-loop curve on examples/shop: run with the cached alternatives, answer the first
// question left, run again with the new rule, and repeat until nothing is asked. Prints one row per
// run. The example is left as it was: the rules file and the reports go to a temporary directory.
//
//   node scripts/answer-curve.ts [--answers c,b,a,...]
//
// Each answer goes through the CLI (`specgap rules answer`), and each run through `specgap run`.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

interface Report {
  analysis: { questions: { id: string; title: string; target: string; resolved: string | null }[]; escalations: unknown[]; records: number };
  timingsMs: { total: number };
}

const ROOT = join(import.meta.dirname, "..");
const SHOP = join(ROOT, "examples/shop");
const { values } = parseArgs({ options: { answers: { type: "string" } } });
const letters = (values.answers ?? "c").split(",");
const tmp = mkdtempSync(join(tmpdir(), "specgap-curve-"));
const rules = join(tmp, "RULES.yml");
const cli = (...args: string[]) => execFileSync(process.execPath, [join(ROOT, "src/cli.ts"), ...args], { encoding: "utf8" });

try {
  const rows: string[] = ["| answers given | questions asked | must-fix (escalated records) | run time |", "| --- | --- | --- | --- |"];
  const log: string[] = [];
  for (let n = 0; ; n++) {
    const out = join(tmp, `run-${n}`);
    cli("run", "--cached", join(SHOP, "specgap-alternatives"), "--root", SHOP, "--out", out, "--rules", rules);
    const report = JSON.parse(readFileSync(join(out, "report.json"), "utf8")) as Report;
    const asked = report.analysis.questions.filter((q) => q.resolved === null);
    rows.push(`| ${n} | ${asked.length} | ${report.analysis.escalations.length} | ${(report.timingsMs.total / 1000).toFixed(1)} s |`);
    if (!asked.length) break;
    const q = asked[0]!;
    const letter = letters[Math.min(n, letters.length - 1)]!;
    const said = cli("rules", "answer", q.id, letter, "--root", SHOP, "--report", out, "--rules", rules, "--text", `answer ${n + 1}: (${letter}) for ${q.id} of run ${n}`);
    log.push(`run ${n}: answered ${q.id} (${letter}) "${q.title}" on ${q.target}\n  ${said.trim().split("\n")[0]}`);
  }
  console.log(rows.join("\n"));
  console.log("\n" + log.join("\n"));
  console.log(`\nrules file after the last answer (${rules}):\n`);
  console.log(readFileSync(rules, "utf8"));
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
