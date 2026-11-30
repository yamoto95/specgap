#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { answerRule, writeRule } from "./answer.ts";
import { failedComment, readComment, withheldComment, withRunFailure } from "./comment.ts";
import { staticConfig } from "./config.ts";
import { UserError } from "./errors.ts";
import { type AlternativeSource, cachedSource, DEFAULT_ALTERNATIVES, generatingSource, generationPrompt, promptHash } from "./generate.ts";
import { DEFAULT_AUTHOR, pullRequestFromEnv, upsertComment } from "./github.ts";
import { anthropicApi, BACKENDS, type BackendName, claudeCli, DEFAULT_MODEL, type Effort, EFFORTS, Llm, LlmError } from "./llm.ts";
import { MESSAGES } from "./messages.ts";
import { mayPost, reachOf, stageArtifact, UPLOAD_VALUES, uploadsValues, type UploadValues } from "./publish.ts";
import { discover, findConfig, replayRun, run, type RunOptions, type RunReport, type Select } from "./run.ts";
import { findTargets } from "./targets.ts";
import { LOCALES, type Locale } from "./types.ts";

const USAGE = `specgap: find behavior your code decided without anyone deciding it

  specgap run [--root <dir>] [--base <ref> | --diff <file> | --targets <file#name,...>] [--config <file>] [--out <dir>]
      Asks the model for ${DEFAULT_ALTERNATIVES} alternatives per changed function in one call, splices them in, keeps those
      that pass your vitest tests, runs them and the original on the inputs from specgap.config.ts, lets the
      resolver decide what the repository already answers, and writes QUESTIONS.md, report.json,
      comment.json and bundle.json.gz to --out (default <root>/.specgap/report).

      --base <ref>              the functions that \`git diff <ref>...HEAD\` changed
      --diff <file>             the functions a saved \`git diff --unified=0\` changed
      --backend anthropic-api | claude-cli   default anthropic-api (your key, from the environment)
      --model <id>              default ${DEFAULT_MODEL}
      --effort <level>          ${EFFORTS.join(" | ")}; default high on the API, the CLI's own default on claude-cli
      --cache <dir>             alternatives and resolver answers per function content hash
                                (default <root>/.specgap/cache); a hit costs no call
      --alternatives <n>        default ${DEFAULT_ALTERNATIVES}
      --concurrency <n>         model calls in flight at once, default 4
      --max-calls <n>           stop calling the model after n calls
      --no-resolve              skip the resolver
      --rules <file>            the owner rules file (default: specgap.config rules, else RULES.yml)
      --locale en | ja          the language of QUESTIONS.md and the comment (default: specgap.config locale, else en)
      --fail-on safety          exit 2 when the safety floor caught anything

  specgap run --cached <dir> [...]
      Uses alternatives written in advance in <dir> and never generates. Targets: --base, --diff, --targets,
      or every cached target. The resolver is off unless --resolve is given.

  specgap generate [--root <dir>] (--base <ref> | --diff <file> | --targets <file#name,...>) [--cache <dir>]
      Writes the changed functions' alternatives into --cache (default <root>/.specgap/cache) and does
      nothing else: it reads the source and the config as text and runs none of the project's code and no
      alternative. Takes --backend, --model, --effort, --alternatives, --concurrency and --max-calls as run
      does. In CI it is the only step that needs the key; \`run --cached\` then runs the alternatives without it.

  specgap replay [--root <dir>] [--config <file>] [--source <id>]... [--out <dir>] [--locale en|ja] [--fail-on safety]
      Runs only the original code on the configured real inputs and reports crashes and safety-floor hits.
      No model, no alternatives. Writes REPLAY.md, replay.json and comment.json to --out
      (default <root>/.specgap/replay).

  In a GitHub Actions job (GITHUB_ACTIONS or GITHUB_EVENT_PATH set), run and replay hide real input and
  output values in comment.json and in what they print, unless the event says the repository is private
  or internal. Any other run, another CI service included, shows them. redactComment in specgap.config
  overrides this: true always hides them, false always shows them. QUESTIONS.md, REPLAY.md and the JSON reports always hold them, and they stay on the
  machine unless a workflow uploads them.

  specgap rules answer <question> <a|b|c> [--text <sentence>] [--report <file>] [--rules <file>]
      Adds the rule of that answer to the owner rules file, with its origin and today's date. The next
      run stops asking about the differences in the rule's scope. Answering again replaces the entry.
      --report defaults to <root>/.specgap/report/report.json.

  specgap comment --from <dir> [--from <dir>]... [--dry-run] [--run-outcome <outcome>] [--author <login>] [--locale en|ja] [--fail-on safety]
      Posts the comment.json of the first <dir> that has one to the pull request in GITHUB_EVENT_PATH,
      or edits the comment specgap posted before: the one by --author (default github-actions[bot])
      that holds specgap's marker. --dry-run prints the body instead. --locale is the language of the
      comment that says no step left one; a comment.json keeps its own language. A comment that shows
      real values is posted only where the event says the repository is private or internal, unless
      specgap.config set redactComment: false; elsewhere a note that it was withheld takes its place.

  specgap artifact --from <dir> [--from <dir>]... --to <dir> [--upload-values auto|true|false] [--bundle]
      Copies into <dir>/<name of each --from> the files that may leave the runner. With values (true, or
      auto where the event says the repository is private or internal): QUESTIONS.md, report.json,
      REPLAY.md, replay.json and comment.json. Without: comment.json when its values are hidden, and a
      report.json with only what \`rules answer\` reads. bundle.json.gz only with --bundle.

  specgap targets [--root <dir>] (--base <ref> | --diff <file> | --targets <file#name,...>) [--cache-key]
      Prints the targets as JSON: id, kind, content hash and the masked context the generator sees.
      --cache-key prints a cache key from the targets' hashes and the model instead, as GitHub output lines.

  Under run and replay, model-written code (alternatives, pin tests) and the project's code run in a
  child process whose environment holds no API key or token: PATH, HOME, the locale, temp directories,
  NODE_*, CI, a few names that hold no secret (USER, SHELL, TERM, TZ, the color switches) and the names
  in specgap.config \`env\`. It runs as your user, with your files: this is not a sandbox.

  Exit codes: 0 done (differences and questions included), 1 specgap itself failed (the model's
  credentials included), 2 --fail-on safety and the safety floor caught something, 3 the run compared
  nothing: no changed function had an alternative that passed the tests and met a real input.`;

function list(s: string | undefined): string[] {
  return (s ?? "").split(",").map((x) => x.trim()).filter(Boolean);
}

function count(flag: string, v: string | undefined, fallback: number): number {
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new UserError(`--${flag} takes a whole number of at least 1, not ${JSON.stringify(v)}`);
  return n;
}

function oneOf<T extends string>(flag: string, v: string | undefined, allowed: readonly T[]): T | undefined {
  if (v === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(v)) throw new UserError(`--${flag} is one of ${allowed.join(", ")}, not ${JSON.stringify(v)}`);
  return v as T;
}

const OPTIONS = {
  root: { type: "string" },
  cached: { type: "string" },
  cache: { type: "string" },
  base: { type: "string" },
  diff: { type: "string" },
  targets: { type: "string" },
  config: { type: "string" },
  out: { type: "string" },
  backend: { type: "string" },
  model: { type: "string" },
  effort: { type: "string" },
  alternatives: { type: "string" },
  concurrency: { type: "string" },
  "max-calls": { type: "string" },
  resolve: { type: "boolean" },
  rules: { type: "string" },
  "fail-on": { type: "string" },
  source: { type: "string", multiple: true },
  text: { type: "string" },
  report: { type: "string" },
  from: { type: "string", multiple: true },
  "dry-run": { type: "boolean" },
  "run-outcome": { type: "string" },
  "cache-key": { type: "boolean" },
  to: { type: "string" },
  "upload-values": { type: "string" },
  bundle: { type: "boolean" },
  locale: { type: "string" },
  author: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

/** The flags each command takes; anything else is a mistake worth one line. */
const ALLOWED: Record<string, readonly (keyof typeof OPTIONS)[]> = {
  run: ["root", "cached", "cache", "base", "diff", "targets", "config", "out", "backend", "model", "effort", "alternatives", "concurrency", "max-calls", "resolve", "rules", "locale", "fail-on"],
  generate: ["root", "cache", "base", "diff", "targets", "config", "backend", "model", "effort", "alternatives", "concurrency", "max-calls"],
  replay: ["root", "config", "out", "rules", "source", "locale", "fail-on"],
  targets: ["root", "base", "diff", "targets", "config", "cache-key", "model", "alternatives"],
  comment: ["from", "dry-run", "run-outcome", "locale", "fail-on", "author"],
  artifact: ["from", "to", "upload-values", "bundle"],
  rules: ["root", "config", "text", "report", "rules"],
};

const FAIL_ON = ["none", "safety"] as const;
/** Exit code 2: the safety floor caught something and the user asked to fail on it. */
const failOn = (flag: string | undefined, safety: number) => (oneOf("fail-on", flag, FAIL_ON) === "safety" && safety > 0 ? 2 : 0);

function selectOf(values: { base?: string; diff?: string; targets?: string }): Select | null {
  const given = [values.base, values.diff, values.targets].filter((x) => x !== undefined);
  if (given.length > 1) throw new UserError("give one of --base, --diff and --targets");
  if (values.base) return { kind: "diff", base: values.base };
  if (values.diff) return { kind: "patch", file: resolve(values.diff) };
  if (values.targets) return { kind: "ids", ids: list(values.targets) };
  return null;
}

/** The model the flags name. Credentials are read when the first call needs them, so a run that hits the cache needs none. */
function llmOf(values: { backend?: string; effort?: string; model?: string; concurrency?: string; "max-calls"?: string }): Llm {
  const backend = oneOf<BackendName>("backend", values.backend, BACKENDS) ?? "anthropic-api";
  const effort = oneOf<Effort>("effort", values.effort, EFFORTS);
  const opts = { model: values.model ?? DEFAULT_MODEL, ...(effort ? { effort } : {}) };
  return new Llm(backend === "claude-cli" ? claudeCli(opts) : anthropicApi(opts), {
    concurrency: count("concurrency", values.concurrency, 4),
    ...(values["max-calls"] !== undefined ? { maxCalls: count("max-calls", values["max-calls"], 1) } : {}),
  });
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  let parsed;
  try {
    parsed = parseArgs({ args: rest, options: OPTIONS, allowPositionals: true, allowNegative: true });
  } catch (e) {
    throw new UserError(`${(e as Error).message}. See specgap help`);
  }
  const { values, positionals } = parsed;
  if (!cmd || values.help || cmd === "help" || cmd === "--help" || cmd === "-h") {
    console.log(USAGE);
    return cmd ? 0 : 1;
  }
  const allowed = ALLOWED[cmd];
  if (!allowed) throw new UserError(`unknown command ${cmd}. See specgap help`);
  const extra = Object.keys(values).filter((k) => !allowed.includes(k as keyof typeof OPTIONS));
  if (extra.length) throw new UserError(`${cmd} does not take --${extra.join(", --")}. See specgap help`);
  if (cmd !== "rules" && positionals.length) throw new UserError(`${cmd} takes no argument ${JSON.stringify(positionals[0])}. See specgap help`);
  const root = resolve(values.root ?? ".");
  const locale = oneOf<Locale>("locale", values.locale, LOCALES);

  if (cmd === "targets") {
    const select = selectOf(values);
    if (!select) throw new UserError("targets needs --base <ref>, --diff <file> or --targets <file#name,...>");
    const d = select.kind === "ids" ? findTargets(root, select.ids) : discover(root, select, findConfig(root, values.config));
    if (values["cache-key"]) {
      // The per-function cache is keyed by content hash and prompt; this key only names a snapshot of it for actions/cache.
      const model = values.model ?? DEFAULT_MODEL;
      const n = count("alternatives", values.alternatives, DEFAULT_ALTERNATIVES);
      const prefix = `specgap-${model}-${n}-`;
      const digest = createHash("sha256")
        .update(d.targets.map((t) => `${t.hash} ${promptHash(model, generationPrompt(t, n))}`).sort().join("\n"))
        .digest("hex")
        .slice(0, 16);
      console.log(`key=${prefix}${digest}\nrestore-key=${prefix}`);
    } else console.log(JSON.stringify(d, null, 2));
    return 0;
  }

  if (cmd === "replay") {
    const { report, outDir, values: shows } = await replayRun({
      root,
      ...(values.config ? { config: values.config } : {}),
      ...(values.out ? { out: values.out } : {}),
      ...(values.rules ? { rules: values.rules } : {}),
      ...(values.source ? { sources: values.source } : {}),
      ...(locale ? { locale } : {}),
    });
    const r = report.replay;
    // The job log of a public repository is public too.
    const hidden = shows === "hidden";
    console.log(
      [
        `specgap replay: ${r.inputsScanned} inputs (${report.sources.map((s) => `${s.id} ${s.inputs}`).join(", ") || "none"}), original only, no model`,
        `harness: ${report.harness.sound ? "sound (the original repeats itself on every input)" : `UNSOUND (${report.harness.selfDiff.length} inputs changed on the second run)`}`,
        `found: ${r.findings.length} replay findings${r.findings.length ? ` (${[...new Set(r.findings.map((f) => `${f.rule} ${f.safety}`))].join(", ")})` : ""}`,
        ...r.findings.map((f) => (hidden ? `  ${f.source} ${f.input}: ${f.safety} (values hidden, see REPLAY.md)` : `  ${f.source} ${f.label || f.input}: ${f.message}`)),
        `time: ${report.timingsMs.total} ms`,
        `wrote ${shown(outDir)}/REPLAY.md, replay.json, comment.json`,
      ].join("\n"),
    );
    return failOn(values["fail-on"], r.findings.length);
  }

  if (cmd === "rules") {
    const [sub, question, letter] = positionals;
    if (sub !== "answer" || !question || !letter || positionals.length > 3) throw new UserError("usage: specgap rules answer <question> <a|b|c> [--text <sentence>]");
    if (letter !== "a" && letter !== "b" && letter !== "c") throw new UserError(`the answer is a, b or c, not ${JSON.stringify(letter)}`);
    let reportPath = resolve(root, values.report ?? ".specgap/report/report.json");
    if (existsSync(reportPath) && statSync(reportPath).isDirectory()) reportPath = join(reportPath, "report.json");
    if (!existsSync(reportPath)) throw new UserError(`no report at ${reportPath}: run specgap first, or pass --report`);
    const report = JSON.parse(readFileSync(reportPath, "utf8")) as RunReport;
    const rule = answerRule(report, { question, letter, ...(values.text ? { text: values.text } : {}), date: new Date().toISOString().slice(0, 10) });
    const config = values.config ? resolve(root, values.config) : ["specgap.config.ts", "specgap.config.mts", "specgap.config.js", "specgap.config.mjs"].map((n) => join(root, n)).find(existsSync);
    const file = resolve(root, values.rules ?? (config ? staticConfig(config).rules?.[0] : undefined) ?? "RULES.yml");
    const done = writeRule(file, rule);
    const shown = relative(process.cwd(), file);
    console.log(`${done} ${rule.id} in ${shown && !shown.startsWith("..") ? shown : file}: ${rule.action} where ${Object.entries(rule.scope).map(([k, v]) => `${k}=${String(v)}`).join(" ")}`);
    console.log("the next run applies it");
    return 0;
  }

  if (cmd === "comment") {
    const dirs = values.from ?? [];
    if (!dirs.length) throw new UserError("comment needs --from <dir> (the --out of run or replay)");
    const found = dirs.map((d) => ({ d, c: readComment(d) })).find((x) => x.c);
    const runFailed = values["run-outcome"] === "failure";
    let c = found?.c ?? failedComment(runFailed ? "run-failed" : "no-comment", locale ?? "en");
    // The first --from is the full run's; a comment from a later one means the run left nothing.
    if (found && runFailed) c = withRunFailure(c, found.d === dirs[0] ? "run" : "replay");
    // Whatever wrote comment.json: real values the user did not opt in to show go only to a private repository.
    const reach = reachOf();
    if (!mayPost(c.values, reach)) {
      console.error(`specgap: withheld the comment from ${found?.d}: it shows real values, and the event says the repository is ${reach === "public" ? "public" : "neither private nor internal"}. Set redactComment in specgap.config`);
      c = withheldComment(c, reach);
    }
    if (values["dry-run"]) console.log(c.body);
    else {
      const posted = await upsertComment(pullRequestFromEnv(), process.env.GITHUB_TOKEN ?? "", c.body, undefined, values.author || DEFAULT_AUTHOR);
      console.log(`specgap: ${posted.action} ${posted.url}`);
    }
    return failOn(values["fail-on"], c.safety);
  }

  if (cmd === "artifact") {
    const from = values.from ?? [];
    if (!from.length || !values.to) throw new UserError("artifact needs --from <dir> (the --out of run or replay) and --to <dir>");
    const choice = oneOf<UploadValues>("upload-values", values["upload-values"], UPLOAD_VALUES) ?? "auto";
    const reach = reachOf();
    const withValues = uploadsValues(choice, reach);
    const staged = stageArtifact(from.map((d) => resolve(d)), resolve(values.to), { values: withValues, bundle: values.bundle ?? false });
    console.log(`specgap artifact: ${withValues ? "with" : "without"} real values (upload-values ${choice}, repository ${reach}): ${staged.join(", ") || "nothing"}`);
    return 0;
  }

  if (cmd === "generate") {
    const select = selectOf(values);
    if (!select) throw new UserError("generate needs --base <ref>, --diff <file> or --targets <file#name,...>");
    const d = select.kind === "ids" ? findTargets(root, select.ids) : discover(root, select, findConfig(root, values.config));
    const llm = llmOf(values);
    const cacheDir = resolve(root, values.cache ?? ".specgap/cache");
    const source = generatingSource({ llm, cacheDir, count: count("alternatives", values.alternatives, DEFAULT_ALTERNATIVES) });
    const got = await Promise.all(d.targets.map(async (t) => ({ id: t.id, a: await source.forTarget(t) })));
    const lookups = { hit: 0, unpinned: 0, miss: 0, stale: 0 };
    for (const { a } of got) lookups[a.lookup]++;
    const stats = llm.stats();
    const failed = got.filter((g) => g.a.error);
    console.log(
      [
        `specgap generate: ${d.targets.length} targets; cache ${lookups.hit + lookups.unpinned} hit, ${lookups.miss} miss, ${lookups.stale} stale; ${stats.calls.generate} model calls${stats.failed ? `, ${stats.failed} failed` : ""}`,
        ...got.flatMap((g) => [...(g.a.error ? [`warning: ${g.id}: ${g.a.error}`] : []), ...(g.a.generated?.problems ?? []).map((p) => `warning: ${g.id}: ${p}`)]),
        ...d.skipped.map((s) => `skipped: ${s.file}${s.name ? `#${s.name}` : ""}: ${s.reason}`),
        `wrote ${cacheDir}`,
      ].join("\n"),
    );
    if (stats.stopped) console.error(`specgap: the model stopped answering: ${stats.stopped}`);
    // A function with no alternatives is a function the next step cannot check: say so in the exit code.
    return stats.stopped || failed.length ? 1 : 0;
  }

  // run
  const cached = values.cached ? cachedSource(resolve(values.cached)) : null;
  const resolving = values.resolve ?? !cached;
  const cacheDir = resolve(root, values.cache ?? ".specgap/cache");
  const llm = !cached || resolving ? llmOf(values) : undefined;
  const alternatives: AlternativeSource = cached ?? generatingSource({ llm: llm!, cacheDir, count: count("alternatives", values.alternatives, DEFAULT_ALTERNATIVES) });
  let select: RunOptions["select"] | null = selectOf(values);
  if (!select && cached) select = { kind: "ids", ids: cached.entries.map((e) => e.target) };
  if (!select) throw new UserError("run needs --base <ref>, --diff <file> or --targets <file#name,...> to know what to generate alternatives for");

  const { report, outDir } = await run({
    root,
    alternatives,
    select,
    ...(values.config ? { config: values.config } : {}),
    ...(values.out ? { out: values.out } : {}),
    ...(values.rules ? { rules: values.rules } : {}),
    ...(locale ? { locale } : {}),
    ...(llm ? { llm } : {}),
    ...(llm && resolving ? { resolve: { llm, cacheDir: join(cacheDir, "verdicts") } } : {}),
  });
  console.log(summary(report, outDir).join("\n"));
  if (report.llm?.stopped) {
    console.error(`specgap: the model stopped answering: ${report.llm.stopped}`);
    return 1;
  }
  const safety = failOn(values["fail-on"], report.analysis.escalations.filter((e) => e.safety).length + report.analysis.replay.findings.length);
  if (safety) return safety;
  const cov = report.coverage;
  if (!cov.compared && cov.notCompared.length) {
    console.error(`specgap: nothing was compared, so this run is not an all-clear: ${cov.notCompared.map((u) => `${u.id} (${u.detail ?? u.reason})`).join(", ")}`);
    return 3;
  }
  return 0;
}

/** A directory as the terminal shows it: relative to where the command ran, when it is inside. */
const shown = (dir: string) => {
  const rel = relative(realpathSync(process.cwd()), dir);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : dir;
};

function summary(report: RunReport, outDir: string): string[] {
  const alts = report.targets.flatMap((t) => t.alternatives);
  const a = report.analysis;
  const c = report.cache;
  const r = report.resolve;
  const asked = a.questions.filter((q) => q.resolved === null).length;
  return [
    `specgap: ${report.targets.length} targets, ${alts.length} alternatives, ${alts.filter((x) => x.status === "test-pass").length} passed the tests`,
    `alternatives: ${report.alternatives}; cache ${c.hit + c.unpinned} hit, ${c.miss} miss, ${c.stale} stale`,
    ...(report.llm ? [`model calls: ${report.llm.calls.generate} to generate, ${report.llm.calls.resolve} to resolve${report.llm.failed ? `, ${report.llm.failed} failed` : ""}`] : []),
    ...report.targets.flatMap((t) => [...(t.error ? [`warning: ${t.id}: ${t.error}`] : []), ...(t.generated?.problems ?? []).map((p) => `warning: ${t.id}: ${p}`)]),
    ...warnings(report),
    `inputs: ${report.sources.map((s) => `${s.id} ${s.inputs}`).join(", ") || "none"}`,
    `rules: ${report.presets.map((p) => `preset ${p} + `).join("")}the defaults${report.rules.map((f) => ` + ${f}`).join("")}`,
    `harness: ${report.harness.sound ? "sound (the original repeats itself on every input)" : `UNSOUND (${report.harness.selfDiff.length} inputs changed on the second original run)`}`,
    ...(r ? [`resolver: ${r.resolutions.length} asked groups, ${r.keep} kept, ${r.fix} to fix, ${r.ask} left to ask (${r.cached} answered from the cache)`] : []),
    `found: ${asked} questions, ${a.escalations.length} escalated records, ${a.replay.findings.length} replay findings, ${a.records} divergence records`,
    ...a.overBudget.map((o) => `warning: ${o.question} shows ${o.chars} characters above the details fold, over the ${MESSAGES[report.locale].budget} budget`),
    `time: ${report.timingsMs.total} ms (${Object.entries(report.timingsMs).filter(([k]) => k !== "total").map(([k, v]) => `${k} ${v}`).join(", ")})`,
    `wrote ${shown(outDir)}/QUESTIONS.md, report.json, comment.json, bundle.json.gz`,
  ];
}

/** What makes the result weaker than it looks: targets no test calls, or no input reaches. */
function warnings(r: RunReport): string[] {
  const kept = r.targets.filter((t) => t.alternatives.some((a) => a.status === "test-pass"));
  const untested = kept.filter((t) => !t.tests.length).map((t) => t.id);
  const unreached = kept.filter((t) => !t.sources.length).map((t) => t.id);
  const allFailed = r.targets.filter((t) => t.alternatives.length && !t.alternatives.some((a) => a.status === "test-pass")).map((t) => t.id);
  return [
    ...(allFailed.length
      ? [`warning: no alternative of ${allFailed.join(", ")} passed the tests, so nothing was compared there. Either the tests pin what the model tried, or its prompt lacks a shape the function relies on (report.json lists each alternative)`]
      : []),
    ...(untested.length ? [`warning: no test calls ${untested.join(", ")}, so its alternatives were kept untested`] : []),
    ...(unreached.length ? [`warning: no input reaches ${unreached.join(", ")}, so its alternatives were never compared`] : []),
  ];
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: unknown) => {
    // A problem with what the user gave is one line; anything else is a bug in specgap and keeps its stack.
    console.error(`specgap: ${e instanceof UserError || e instanceof LlmError ? e.message : ((e as Error)?.stack ?? String(e))}`);
    process.exit(1);
  },
);
