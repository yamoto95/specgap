// Runs action/action.yml on this machine, the way GitHub would, against examples/shop:
//
//   npm run build && node scripts/action-local.ts
//
// - The pull request comes from a fake event payload (test/fixtures/ci/event.json, a private repository)
//   and a fake diff (test/fixtures/ci/pr.diff). The diff also touches a file the shop's config excludes.
// - The GitHub REST API is a server on 127.0.0.1 that keeps comments in memory. ANTHROPIC_BASE_URL points
//   at the same server, so a model call would show up in its log. Nothing reaches GitHub or Anthropic.
// - `uses:` steps (actions/cache, actions/upload-artifact) need GitHub's services. They are logged, not run.
//   The cache is "restored" by copying the example's hand-written alternatives in, as a cache from an
//   earlier run would hold them.
// - `run:` steps run in bash with the step's env, after the action's own ${{ }} expressions are evaluated.
//
// The action runs six times on one pull request: mode replay, mode full, mode full again (a second
// trigger), mode full with fail-on safety, mode full with an event that says the repository is public,
// and mode full on a checkout that kept its token. Afterwards the pull request must hold exactly one
// comment by the bot with the marker, a comment someone else wrote with the marker must be untouched,
// the model must have had no call, the fail-on run must fail on the safety floor, the public run must
// leave no real value in the comment, the job log or the artifact, and the last run must stop before it
// runs anything. A static check reads action.yml: only the generate step gets the API key, and only the
// comment step gets the token.

import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

const ROOT = join(import.meta.dirname, "..");
const SHOP = join(ROOT, "examples/shop");
const MARKER = "<!-- specgap:pr-comment -->";
if (!existsSync(join(ROOT, "dist/cli.js"))) throw new Error("run `npm run build` first: the action runs the built CLI, as an installed package would");

// ---- the fake GitHub (and Anthropic) API ----

interface Comment {
  id: number;
  body: string;
  html_url: string;
  user: { login: string };
}
const comments: Comment[] = [
  { id: 1, body: "Looks good to me.", html_url: "http://local/1", user: { login: "octocat" } },
  // Anyone can comment on a public pull request, marker included.
  { id: 2, body: `${MARKER}\nplanted`, html_url: "http://local/2", user: { login: "mallory" } },
];
const requests: string[] = [];
let nextId = 100;
const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  let raw = "";
  req.on("data", (d: Buffer) => (raw += d));
  req.on("end", () => {
    const u = new URL(req.url!, "http://local");
    requests.push(`${req.method} ${u.pathname}${u.search}`);
    const send = (status: number, v: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(v));
    };
    if (u.pathname.startsWith("/anthropic")) return send(401, { type: "error", error: { type: "authentication_error", message: "local stand-in: no model calls in this check" } });
    if (req.headers.authorization !== "Bearer local-token") return send(401, { message: "Bad credentials" });
    let m: RegExpExecArray | null;
    if (req.method === "GET" && u.pathname === "/repos/example/shop/issues/7/comments") {
      const page = Number(u.searchParams.get("page") ?? 1);
      const per = Number(u.searchParams.get("per_page") ?? 30);
      return send(200, comments.slice((page - 1) * per, page * per));
    }
    if (req.method === "POST" && u.pathname === "/repos/example/shop/issues/7/comments") {
      const c = { id: nextId++, body: (JSON.parse(raw) as { body: string }).body, html_url: `http://local/example/shop/pull/7#issuecomment-${nextId - 1}`, user: { login: "github-actions[bot]" } };
      comments.push(c);
      return send(201, c);
    }
    if (req.method === "PATCH" && (m = /^\/repos\/example\/shop\/issues\/comments\/(\d+)$/.exec(u.pathname))) {
      const c = comments.find((x) => x.id === Number(m![1]));
      if (!c) return send(404, { message: "Not Found" });
      c.body = (JSON.parse(raw) as { body: string }).body;
      return send(200, c);
    }
    send(404, { message: "Not Found" });
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const api = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

// ---- GitHub Actions expressions: the subset action.yml uses ----

type Ctx = Record<string, unknown>;
const truthy = (v: unknown) => !(v === false || v === 0 || v === "" || v === null || v === undefined || Number.isNaN(v));
const num = (v: unknown) => (v === null || v === undefined ? 0 : typeof v === "boolean" ? Number(v) : typeof v === "string" ? (v.trim() === "" ? 0 : Number(v)) : typeof v === "number" ? v : NaN);
const loose = (a: unknown, b: unknown) => {
  a ??= null;
  b ??= null;
  if (typeof a === "string" && typeof b === "string") return a.toLowerCase() === b.toLowerCase();
  if (typeof a === typeof b) return a === b;
  return num(a) === num(b);
};

function evaluate(expr: string, ctx: Ctx, failed: boolean): unknown {
  const tokens = expr.match(/'(?:[^']|'')*'|&&|\|\||==|!=|!|\(|\)|[A-Za-z_][\w.-]*\(\)|[A-Za-z_][\w.-]*|\d+/g) ?? [];
  let i = 0;
  const primary = (): unknown => {
    const t = tokens[i++];
    if (t === undefined) throw new Error(`unexpected end of ${expr}`);
    if (t === "(") {
      const v = or();
      if (tokens[i++] !== ")") throw new Error(`missing ) in ${expr}`);
      return v;
    }
    if (t === "!") return !truthy(primary());
    if (t.startsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
    if (/^\d+$/.test(t)) return Number(t);
    if (t === "true" || t === "false") return t === "true";
    if (t === "null") return null;
    if (t.endsWith("()")) {
      const f = t.slice(0, -2);
      if (f === "always") return true;
      if (f === "success") return !failed;
      if (f === "failure") return failed;
      if (f === "cancelled") return false;
      throw new Error(`unknown function ${f} in ${expr}`);
    }
    return t.split(".").reduce<unknown>((o, k) => (o === null || o === undefined ? undefined : (o as Ctx)[k]), ctx);
  };
  const cmp = (): unknown => {
    let l = primary();
    while (tokens[i] === "==" || tokens[i] === "!=") {
      const op = tokens[i++];
      const r = primary();
      l = op === "==" ? loose(l, r) : !loose(l, r);
    }
    return l;
  };
  const and = (): unknown => {
    let l = cmp();
    while (tokens[i] === "&&") {
      i++;
      const r = cmp();
      l = truthy(l) ? r : l;
    }
    return l;
  };
  const or = (): unknown => {
    let l = and();
    while (tokens[i] === "||") {
      i++;
      const r = and();
      l = truthy(l) ? l : r;
    }
    return l;
  };
  const v = or();
  if (i < tokens.length) throw new Error(`cannot evaluate ${expr} past ${tokens[i]}`);
  return v;
}

const interpolate = (s: string, ctx: Ctx, failed: boolean) => s.replace(/\$\{\{\s*([\s\S]*?)\s*\}\}/g, (_, e: string) => String(evaluate(e, ctx, failed) ?? ""));

// ---- the runner ----

interface Step {
  id?: string;
  if?: string;
  uses?: string;
  run?: string;
  shell?: string;
  env?: Record<string, string>;
  with?: Record<string, string>;
  "working-directory"?: string;
  "continue-on-error"?: boolean;
}
interface Action {
  inputs: Record<string, { default?: string }>;
  runs: { steps: Step[] };
}

const action = parseYaml(readFileSync(join(ROOT, "action/action.yml"), "utf8")) as Action;
const event = JSON.parse(readFileSync(join(ROOT, "test/fixtures/ci/event.json"), "utf8")) as { repository: object };

// The workspace: a copy of the example with specgap and vitest installed, as `npm ci` would leave it.
const temp = mkdtempSync(join(tmpdir(), "specgap-action-"));
const workspace = join(temp, "workspace");
cpSync(SHOP, workspace, { recursive: true, filter: (src) => !/[/\\](node_modules|\.specgap)(?:[/\\]|$)/.test(src) });
mkdirSync(join(workspace, "node_modules/.bin"), { recursive: true });
symlinkSync(join(ROOT, "node_modules/vitest"), join(workspace, "node_modules/vitest"));
symlinkSync(ROOT, join(workspace, "node_modules/specgap"));
symlinkSync(join(ROOT, "dist/cli.js"), join(workspace, "node_modules/.bin/specgap"));

interface JobResult {
  failed: boolean;
  steps: { name: string; outcome: string; ms: number }[];
  /** What the `run:` steps printed: the job log. */
  log: string;
}

/** Every file under `dir`, relative to it. */
const filesUnder = (dir: string) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name).slice(dir.length + 1))
    .sort();

/** Async, so the stand-in API in this process keeps answering while a step runs. */
function bash(script: string, cwd: string, env: Record<string, string>): Promise<{ status: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn("bash", ["--noprofile", "--norc", "-eo", "pipefail", script], { cwd, env });
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (out += d));
    child.on("close", (status) => resolve({ status, out }));
  });
}

/** `repository` changes the event's repository, as another repository's event would hold it. */
async function runAction(name: string, with_: Record<string, string>, repository: object = {}): Promise<JobResult> {
  const runnerTemp = join(temp, `runner-${name}`);
  mkdirSync(runnerTemp, { recursive: true });
  const ev = { ...event, repository: { ...event.repository, ...repository } };
  const eventPath = join(runnerTemp, "event.json");
  writeFileSync(eventPath, JSON.stringify(ev));
  const github = { event: ev, token: "local-token", workspace, action_path: join(ROOT, "action"), repository: "example/shop" };
  const runner = { temp: runnerTemp, os: "Linux" };
  const inputs: Record<string, string> = {};
  for (const [k, v] of Object.entries(action.inputs)) inputs[k] = interpolate(v.default ?? "", { github, runner }, false);
  Object.assign(inputs, with_);
  const steps: Record<string, { outputs: Record<string, string>; outcome: string; conclusion: string }> = {};
  const result: JobResult = { failed: false, steps: [], log: "" };
  console.log(`\n== action run "${name}" (${Object.entries(with_).map(([k, v]) => `${k}=${v}`).join(", ")})`);

  for (const [n, step] of action.runs.steps.entries()) {
    const ctx: Ctx = { inputs, github, runner, steps };
    const label = step.id ?? step.uses ?? `step ${n + 1}`;
    // As on GitHub: a condition with no status function means `success() && (condition)`.
    const given = step.if ? step.if.replace(/^\$\{\{\s*|\s*\}\}$/g, "") : "";
    const cond = !given ? "success()" : /\b(?:success|failure|always|cancelled)\(\)/.test(given) ? given : `success() && (${given})`;
    const id = step.id ?? `_${n}`;
    if (!truthy(evaluate(cond, ctx, result.failed))) {
      steps[id] = { outputs: {}, outcome: "skipped", conclusion: "skipped" };
      result.steps.push({ name: label, outcome: "skipped", ms: 0 });
      continue;
    }
    const t0 = performance.now();
    const with2 = Object.fromEntries(Object.entries(step.with ?? {}).map(([k, v]) => [k, interpolate(String(v), ctx, result.failed)]));
    let outcome = "success";
    const outputs: Record<string, string> = {};
    if (step.uses) {
      if (step.uses.startsWith("actions/cache/restore")) {
        // A cache from an earlier run on this pull request: the example's hand-written alternatives.
        cpSync(join(SHOP, "specgap-alternatives"), with2.path!, { recursive: true });
        outputs["cache-hit"] = "false";
        outputs["cache-matched-key"] = `${with2["restore-keys"]}earlier`;
        console.log(`   ${step.uses}: not run here. Restored ${readdirSync(with2.path!).length} entries as if under ${outputs["cache-matched-key"]}; key ${with2.key}`);
      } else if (step.uses.startsWith("actions/cache/save")) {
        console.log(`   ${step.uses}: not run here. Would save ${readdirSync(with2.path!).length} entries under ${with2.key}`);
      } else if (step.uses.startsWith("actions/upload-artifact")) {
        const paths = with2.path!.split("\n").filter(Boolean);
        console.log(`   ${step.uses}: not run here. Would upload ${paths.filter(existsSync).map((p) => `${p.slice(runnerTemp.length + 1)}/ (${filesUnder(p).join(", ")})`).join("; ")}`);
      } else throw new Error(`no stand-in for ${step.uses}`);
    } else {
      const output = join(runnerTemp, `output-${n}`);
      writeFileSync(output, "");
      const script = join(runnerTemp, `step-${n}.sh`);
      writeFileSync(script, step.run!);
      const env: Record<string, string> = {
        PATH: process.env.PATH!,
        HOME: process.env.HOME ?? temp,
        RUNNER_TEMP: runnerTemp,
        GITHUB_OUTPUT: output,
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_REPOSITORY: "example/shop",
        GITHUB_API_URL: api,
        ANTHROPIC_BASE_URL: `${api}/anthropic`,
        npm_config_update_notifier: "false",
      };
      for (const [k, v] of Object.entries(step.env ?? {})) env[k] = interpolate(String(v), ctx, result.failed);
      const cwd = join(workspace, interpolate(step["working-directory"] ?? ".", ctx, result.failed));
      const r = await bash(script, cwd, env);
      result.log += r.out;
      const shown = r.out.trim().split("\n").map((l) => `   | ${l}`).join("\n");
      console.log(`   ${label}: exit ${r.status}\n${shown}`);
      outcome = r.status === 0 ? "success" : "failure";
      for (const line of readFileSync(output, "utf8").split("\n")) {
        const at = line.indexOf("=");
        if (at > 0) outputs[line.slice(0, at)] = line.slice(at + 1);
      }
    }
    const conclusion = outcome === "failure" && step["continue-on-error"] ? "success" : outcome;
    steps[id] = { outputs, outcome, conclusion };
    if (conclusion === "failure") result.failed = true;
    result.steps.push({ name: label, outcome, ms: Math.round(performance.now() - t0) });
  }
  console.log(`   job: ${result.failed ? "failed" : "succeeded"}; ${result.steps.map((s) => `${s.name} ${s.outcome}${s.ms ? ` ${s.ms} ms` : ""}`).join(", ")}`);
  return result;
}

const failures: string[] = [];
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
};

try {
  // Who gets the secrets, read from action.yml itself.
  const envOf = (name: string) => action.runs.steps.filter((st) => Object.keys(st.env ?? {}).includes(name)).map((st) => st.id ?? "comment");
  const text = readFileSync(join(ROOT, "action/action.yml"), "utf8");
  check(JSON.stringify(envOf("ANTHROPIC_API_KEY")) === '["generate"]' && (text.match(/inputs\.anthropic-api-key/g) ?? []).length === 1, "only the generate step gets the API key");
  check(JSON.stringify(envOf("GITHUB_TOKEN")) === '["comment"]' && (text.match(/inputs\.github-token/g) ?? []).length === 1, "only the comment step gets the token");
  const order = action.runs.steps.map((st) => st.id ?? "");
  check(order.indexOf("generate") < order.indexOf("replay") && order.indexOf("generate") < order.indexOf("run"), "the generate step comes before every step that runs code");

  const common = { "diff-file": join(ROOT, "test/fixtures/ci/pr.diff") };
  const replayOnly = await runAction("replay", { ...common, mode: "replay" });
  const mine = () => comments.filter((c) => c.body.includes(MARKER) && c.user.login === "github-actions[bot]");
  const afterReplay = mine()[0]?.body ?? "";
  const full = await runAction("full", { ...common });
  const again = await runAction("full-again", { ...common });
  const failing = await runAction("fail-on-safety", { ...common, "fail-on": "safety" });
  const body = mine()[0]!.body;
  const publicRun = await runAction("public", { ...common }, { private: false, visibility: "public" });
  const publicBody = mine()[0]!.body;
  // A checkout that kept its token: the job must stop before it runs anything.
  execFileSync("git", ["init", "-q", workspace]);
  execFileSync("git", ["-C", workspace, "config", "http.https://github.com/.extraheader", "AUTHORIZATION: basic bG9jYWw="]);
  const persisted = await runAction("persisted-token", { ...common });
  rmSync(join(workspace, ".git"), { recursive: true, force: true });

  console.log("\n== checks");
  check(!replayOnly.failed && !full.failed && !again.failed, "the three runs without fail-on succeed");
  check(full.steps.find((st) => st.name === "generate")?.outcome === "success", "the generate step succeeds with no key when every function hits the cache");
  check(afterReplay.includes("## specgap (replay only)") && afterReplay.includes("Cannot read properties of undefined (reading 'line1')"), "the replay-only comment shows the order 1047 crash");
  check(mine().length === 1 && comments.length === 3, "the pull request holds one specgap comment by the bot, next to the human ones");
  check(comments.find((c) => c.id === 2)!.body === `${MARKER}\nplanted`, "a comment someone else wrote with the marker is never edited");
  const artifact = (run: string) => filesUnder(join(temp, `runner-${run}/specgap/artifact`));
  check(
    JSON.stringify(artifact("full")) === JSON.stringify(["replay/REPLAY.md", "replay/comment.json", "replay/replay.json", "report/QUESTIONS.md", "report/comment.json", "report/report.json"]) &&
      existsSync(join(temp, "runner-full/specgap/report/bundle.json.gz")),
    "on a private repository the artifact holds the reports, and bundle.json.gz stays on the runner unless upload-bundle is true",
  );
  // The crash's message and the customer's name on the order that hit it.
  const VALUES = ["Cannot read properties", "Hana Wexley"];
  const publicFiles = artifact("public");
  const valuesIn = (text: string) => VALUES.filter((v) => text.includes(v));
  check(
    !publicRun.failed &&
      publicBody.includes("Real input and output values are hidden") &&
      !valuesIn(publicBody).length &&
      !valuesIn(publicRun.log).length &&
      JSON.stringify(publicFiles) === JSON.stringify(["replay/comment.json", "report/comment.json", "report/report.json"]) &&
      !publicFiles.some((f) => valuesIn(readFileSync(join(temp, "runner-public/specgap/artifact", f), "utf8")).length),
    "on a public repository no real value reaches the comment, the job log or the artifact",
  );
  check(persisted.failed && persisted.steps[0]!.outcome === "failure" && ["generate", "replay", "run"].every((n) => persisted.steps.find((st) => st.name === n)?.outcome === "skipped"), "a checkout that kept its token stops the job before any code runs");
  check(requests.filter((r) => r.startsWith("POST")).length === 1 && requests.filter((r) => r.startsWith("PATCH")).length === 5, "one POST, then a PATCH of the same comment on each later run");
  check(mine()[0]!.body.includes("specgap stopped before it wrote a report"), "the comment of the stopped run says so");
  check(!requests.some((r) => r.includes("/anthropic")), "no model call reached the stand-in API");
  check(failing.failed && failing.steps.at(-1)!.outcome === "failure", "fail-on safety fails the job on the order 1047 crash");
  check(body.includes("**Must fix**") && body.includes("## Q1.") && body.includes(" · 2 functions · "), "the full comment has must-fix, questions and a footer for the 2 included targets");
  const report = JSON.parse(readFileSync(join(temp, "runner-full/specgap/report/report.json"), "utf8")) as { skipped: { file: string; reason: string }[]; cache: Record<string, number> };
  check(report.skipped.some((s) => s.file === "inputs/discount-grid.ts" && s.reason === "excluded by specgap.config targets"), "the excluded file in the diff is reported, not generated");
  check(report.cache.hit === 2 && report.cache.miss === 0, "both targets hit the restored cache");
  const keyStep = readFileSync(join(temp, `runner-full/output-${action.runs.steps.findIndex((st) => st.id === "key")}`), "utf8");
  check(/^key=specgap-claude-fable-5-2-5-[0-9a-f]{16}\nrestore-key=specgap-claude-fable-5-2-5-\n$/.test(keyStep), "the cache key is computed from the function hashes");

  writeFileSync(join(temp, "comment.md"), body);
  console.log(`\n== the comment of the public run (${publicBody.length} characters)\n`);
  console.log(publicBody);
  console.log(`\n== the comment on the pull request (${body.length} characters), also in ${join(temp, "comment.md")}\n`);
  console.log(body);
  console.log(`\n== requests to the stand-in API\n${requests.join("\n")}`);
} finally {
  server.close();
  if (!process.env.KEEP) rmSync(temp, { recursive: true, force: true });
}
if (failures.length) {
  console.error(`\n${failures.length} check(s) failed`);
  process.exit(1);
}
