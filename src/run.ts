import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type Bundle, writeBundle } from "./bundle.ts";
import { cpLength } from "./codec.ts";
import { parseConfig, type Preset, type SpecgapConfig, staticConfig } from "./config.ts";
import { UserError } from "./errors.ts";
import type { AlternativeSource, Alternatives } from "./generate.ts";
import { analyze } from "./analyze.ts";
import { replayComment, runComment } from "./comment.ts";
import { type CommentValues, commentValues, type Reach, reachOf } from "./publish.ts";
import type { Llm, LlmStats, Purpose } from "./llm.ts";
import { bundleTargets, loadSource, oracleCall, record, type LoadedSource } from "./observe.ts";
import { code } from "./markdown.ts";
import { MESSAGES, type Messages } from "./messages.ts";
import { renderQuestions, replayLines } from "./questions.ts";
import { replay } from "./replay.ts";
import { type Evidence, gatherEvidence, oracleEvidence, type ResolveReport, resolveGroups } from "./resolve.ts";
import { loadRules } from "./rules.ts";
import { TestRunner } from "./runner.ts";
import { executorEnv, inExecutor } from "./sandbox.ts";
import { spliceFile } from "./splice.ts";
import { type ChangedTarget, type Discovery, EXCLUDED, findTargets, functionText, gitChanges, parseDiff, type Skipped, targetsFromDiff } from "./targets.ts";
import type { AltId, AlternativeStatus, AnalysisReport, Coverage, InputId, Locale, QuestionOption, ReplayReport, Resolution, TargetId, Uncompared, VariantLabel } from "./types.ts";

// `specgap run`: discovery -> alternatives (cache or model) -> switch modules -> one vitest
// instance (baseline, then every alternative against the test files that call its target) ->
// recorder -> the offline core -> the resolver (model) on what is left to ask.

export const DEFAULT_RULES = fileURLToPath(new URL("../rules/default.yml", import.meta.url));
const presetFile = (p: Preset) => fileURLToPath(new URL(`../rules/presets/${p}.yml`, import.meta.url));

/** The opt-in presets first, so they come before the default presets; then the defaults; then the owner's files. */
export const ruleFilesOf = (root: string, config: Pick<SpecgapConfig, "rules" | "presets">, given?: string) => [
  ...(config.presets ?? []).map(presetFile),
  DEFAULT_RULES,
  ...ownerRuleFiles(root, config.rules, given),
];
const CONFIG_NAMES = ["specgap.config.ts", "specgap.config.mts", "specgap.config.js", "specgap.config.mjs"];

export interface RunOptions {
  root: string;
  alternatives: AlternativeSource;
  select: Select;
  config?: string;
  /** The owner rules file, in place of the config's `rules` (default `RULES.yml` at the root when it exists). */
  rules?: string;
  out?: string;
  /** The language of what the run writes for people, over the config's `locale`. Default `en`. */
  locale?: Locale;
  /** The model shared by generation and the resolver, for the report's counts. */
  llm?: Llm;
  /** Runs the resolver on the asked groups with `llm`. Raw answers are cached in `cacheDir`. */
  resolve?: { llm: Llm; cacheDir: string };
}

/**
 * Targets: an explicit `${file}#${name}` list, the changes of `base...HEAD`, or the changes in a saved
 * `git diff --unified=0` file. The config's `targets.include` and `exclude` apply to the last two.
 */
export type Select = { kind: "ids"; ids: readonly string[] } | { kind: "diff"; base: string } | { kind: "patch"; file: string };

export interface TargetReport {
  id: TargetId;
  kind: ChangedTarget["kind"];
  hash: string;
  lookup: Alternatives["lookup"];
  /** Set when this run asked the model for the target's alternatives. */
  generated?: Alternatives["generated"];
  /** Why the target has no alternatives this run. */
  error?: string;
  /** Test files that called the target on the original. */
  tests: string[];
  /** Sources whose inputs reached the target on the original. */
  sources: string[];
  alternatives: { id: AltId; status: AlternativeStatus; error?: string }[];
}

// Reports leave the root out: it is a path on the machine that ran, and the artifact is shared.
export interface RunReport {
  format: "specgap/run@1";
  /** The language of the questions' titles and options. */
  locale: Locale;
  alternatives: string;
  timingsMs: Record<string, number>;
  /** Model calls this run made, or null when it made none and had no model. */
  llm: LlmStats | null;
  /** Lookups per target: `hit` and `unpinned` cost no call, `miss` and `stale` were generated (or failed). */
  cache: Record<Alternatives["lookup"], number>;
  /** Test files by their outcome on the original. Only the passing ones judge alternatives. */
  tests: { passing: string[]; failing: string[]; skipped: string[] };
  /** Owner rule files read after the defaults. */
  rules: string[];
  /** The opt-in presets specgap.config turned on. */
  presets: Preset[];
  targets: TargetReport[];
  skipped: Skipped[];
  sources: { id: string; inputs: number; reached: string[] }[];
  /** The original must give the same output twice on every input. Anything else makes every difference suspect. */
  harness: { sound: boolean; selfDiff: { source: string; input: string }[] };
  analysis: {
    records: number;
    askedRecords: number;
    /**
     * Every asked group. `resolved` is set when the resolver decided it; the rest are asked in QUESTIONS.md.
     * `options` holds the rule each answer adds, for `specgap rules answer`.
     */
    questions: { id: string; title: string; target: string; alts: string[]; inputs: number; visibleChars: number; resolved: "keep" | "fix" | null; options: QuestionOption[] }[];
    /** Questions whose part above the details fold is longer than the locale's budget. */
    overBudget: AnalysisReport["overBudget"];
    escalations: { target: string; alt: string; input: string; safety: string | null; rule: string | null }[];
    replay: ReplayReport;
    internalOnly: AnalysisReport["internalOnly"];
  };
  /** The resolver's outcome per asked group, or null when it did not run. */
  resolve: (Omit<ResolveReport, "resolutions"> & { keep: number; fix: number; ask: number; resolutions: Resolution[] }) | null;
  coverage: Coverage;
}

/**
 * Compared: a target with an alternative that passed the tests and an input that reached it. Every other
 * target, and every skipped change the config did not exclude, is listed with its reason.
 */
export function coverageOf(targets: readonly TargetReport[], skipped: readonly Skipped[]): Coverage {
  const notCompared: Uncompared[] = [];
  let compared = 0;
  for (const t of targets) {
    if (!t.alternatives.length) notCompared.push(t.error ? { id: t.id, reason: "error", detail: t.error } : { id: t.id, reason: t.lookup === "stale" ? "stale" : "miss" });
    else if (!t.alternatives.some((a) => a.status === "test-pass")) notCompared.push({ id: t.id, reason: "all-failed" });
    else if (!t.sources.length) notCompared.push({ id: t.id, reason: "unreached" });
    else compared++;
  }
  for (const s of skipped) if (s.reason !== EXCLUDED) notCompared.push({ id: `${s.file}${s.name ? `#${s.name}` : ""}`, reason: "skipped", detail: s.reason });
  return { compared, notCompared };
}

export interface RunResult {
  report: RunReport;
  analysis: AnalysisReport;
  replay: ReplayReport;
  questions: string;
  outDir: string;
}

export function findConfig(root: string, given?: string): string {
  if (given) {
    const p = isAbsolute(given) ? given : resolve(root, given);
    if (!existsSync(p)) throw new UserError(`config ${p} not found`);
    return p;
  }
  const p = CONFIG_NAMES.map((n) => join(root, n)).find(existsSync);
  if (!p) throw new UserError(`no ${CONFIG_NAMES.join(" / ")} in ${root}: specgap needs real inputs to compare on`);
  return p;
}

/** The targets a run would look at. Excluded files are dropped here, before any alternative is generated. */
export function discover(root: string, select: Select, configPath: string): Discovery {
  if (select.kind === "ids") return findTargets(root, select.ids);
  const changes = select.kind === "diff" ? gitChanges(root, select.base) : parseDiff(readFileSync(resolve(root, select.file), "utf8"));
  return targetsFromDiff(root, changes, staticConfig(configPath).targets ?? {});
}

/**
 * Owner rule files that exist: the given one, else the config's `rules`, else `RULES.yml` at the root.
 * A file nobody has answered into yet is not an error; the report lists the files it read.
 */
export function ownerRuleFiles(root: string, configRules: readonly string[] | undefined, given?: string): string[] {
  const named = given ? [given] : (configRules ?? ["RULES.yml"]);
  return named.map((r) => resolve(root, r)).filter(existsSync);
}

const lap = (t: Record<string, number>, k: string, since: number) => (t[k] = Math.round(performance.now() - since));

/**
 * What the executor needs: the targets and their alternatives, already found and generated by the
 * process that holds the model's credentials. Plain data, so it crosses the process boundary.
 */
export interface ExecutePlan {
  root: string;
  configPath: string;
  found: Discovery;
  alts: [TargetId, Alternatives][];
  describe: string;
  out?: string;
  rules?: string;
  locale?: Locale;
  /** The resolver's model, reached through the parent. Null when the resolver does not run. */
  resolve: { model: string; cacheDir: string } | null;
  /** Who can read the comment, from the parent's environment: the executor's holds no GitHub variable. */
  reach: Reach;
  /** `Date.now()` when the run started, in the parent. */
  startedAt: number;
  timings: Record<string, number>;
}

/** The executor's only way to the model: the parent makes the call and keeps the credentials. */
export interface ExecutorLink {
  call(purpose: Purpose, prompt: string): Promise<string>;
  stats(): Promise<LlmStats | null>;
}

/** What the executor process runs: the code part of `run`, or a replay. */
export type Job = { kind: "run"; plan: ExecutePlan } | { kind: "replay"; plan: ReplayPlan };
export type JobResult<J extends Job> = J extends { kind: "run" } ? RunResult : ReplayResult;

/**
 * Finds the targets and gets their alternatives here, in the process that may hold the model's
 * credentials, without running any of the project's code. Everything that runs code (the config, the
 * tests, the alternatives, the inputs, the oracles, the pin tests) runs in a child process whose
 * environment holds no credential (see sandbox.ts).
 */
export async function run(opts: RunOptions): Promise<RunResult> {
  const startedAt = Date.now();
  const timings: Record<string, number> = {};
  const root = realpathSync(resolve(opts.root));
  const configPath = findConfig(root, opts.config);
  let t = performance.now();
  const found = discover(root, opts.select, configPath);
  lap(timings, "discover", t);

  // Alternatives for every target at once: a model-backed source limits its own concurrency.
  t = performance.now();
  const alts = await Promise.all(found.targets.map(async (x) => [x.id, await opts.alternatives.forTarget(x)] as [TargetId, Alternatives]));
  lap(timings, "generate", t);

  const plan: ExecutePlan = {
    root,
    configPath,
    found,
    alts,
    describe: opts.alternatives.describe,
    ...(opts.out ? { out: opts.out } : {}),
    ...(opts.rules ? { rules: opts.rules } : {}),
    ...(opts.locale ? { locale: opts.locale } : {}),
    resolve: opts.resolve ? { model: opts.resolve.llm.model, cacheDir: opts.resolve.cacheDir } : null,
    reach: reachOf(),
    startedAt,
    timings,
  };
  const env = executorEnv(process.env, staticConfig(configPath).env ?? []);
  return inExecutor({ kind: "run", plan }, { call: (purpose, prompt) => opts.resolve!.llm.call(purpose, prompt), stats: async () => opts.llm?.stats() ?? null }, env);
}

/** The part of a run that runs code. It runs in the executor process, started by `run`. */
export async function execute(plan: ExecutePlan, link: ExecutorLink): Promise<RunResult> {
  const timings = { ...plan.timings };
  const { root, configPath, found } = plan;
  const alts = new Map(plan.alts);
  // Tests and the code under test often read files relative to the working directory.
  process.chdir(root);
  // One switch module per file. Targets without usable alternatives are not spliced.
  let t = performance.now();
  const byFile = new Map<string, ChangedTarget[]>();
  for (const target of found.targets) if (alts.get(target.id)!.blocks.length) byFile.set(target.file, [...(byFile.get(target.file) ?? []), target]);
  const switchModules = new Map<string, string>();
  const blockResults = new Map<TargetId, { ok: boolean; error?: string }[]>();
  for (const [file, ts] of byFile) {
    const s = spliceFile(file, readFileSync(join(root, file), "utf8"), ts.map((x) => ({ id: x.id, name: x.name, blocks: alts.get(x.id)!.blocks })));
    switchModules.set(join(root, file), s.text);
    for (const [id, r] of s.results) blockResults.set(id, r);
  }
  lap(timings, "splice", t);

  t = performance.now();
  const runner = await TestRunner.create(root, switchModules);
  lap(timings, "vitestStart", t);
  try {
    // The config loads through the same pipeline, after the switch modules exist, so whatever it imports is spliced.
    const config: SpecgapConfig = parseConfig((await runner.import<{ default: unknown }>(configPath)).default);
    const { targets, skipped } = found;

    t = performance.now();
    const baseline = await runner.baseline(await runner.testFiles(config.tests?.include));
    lap(timings, "baseline", t);

    t = performance.now();
    const jobs = targets.flatMap((x) =>
      (blockResults.get(x.id) ?? []).flatMap((r, i) => (r.ok ? [{ target: x.id, alt: i + 1, tests: baseline.callers.get(x.id) ?? [] }] : [])),
    );
    const passed = await runner.alternatives(jobs);
    lap(timings, "alternatives", t);

    const statusOf = (id: TargetId, k: number): { status: AlternativeStatus; error?: string } => {
      const r = blockResults.get(id)![k - 1]!;
      if (!r.ok) return { status: "splice-error", error: r.error! };
      return { status: passed.get(`${id}|${k}`) ? "test-pass" : "test-fail" };
    };
    const survivors = new Map<TargetId, number[]>();
    for (const x of targets) {
      const n = blockResults.get(x.id)?.length ?? 0;
      const ks = Array.from({ length: n }, (_, i) => i + 1).filter((k) => statusOf(x.id, k).status === "test-pass");
      if (ks.length) survivors.set(x.id, ks);
    }

    t = performance.now();
    const sources: LoadedSource[] = [];
    for (const c of config.inputs) sources.push(await loadSource(c, root, (abs) => runner.import(abs)));
    lap(timings, "loadInputs", t);
    t = performance.now();
    const rec = await record(sources, survivors, config.timeoutMs ?? 10_000);
    lap(timings, "record", t);

    t = performance.now();
    const bundle: Bundle = {
      targets: bundleTargets(targets, sources),
      sources: sources.map((s) => s.source),
      inputs: sources.flatMap((s) => s.inputs),
      observations: rec.observations,
    };
    const ruleFiles = ownerRuleFiles(root, config.rules, plan.rules);
    const rules = loadRules(...ruleFilesOf(root, config, plan.rules));
    const locale = plan.locale ?? config.locale ?? "en";
    const values = commentValues(plan.reach, config.redactComment);
    const analysis = analyze(bundle, rules, { titles: config.titles ?? {}, locale, redact: values === "hidden" });
    const replayReport = replay(bundle, rules);
    lap(timings, "analyze", t);

    let resolved: ResolveReport | null = null;
    if (plan.resolve && analysis.questions.length) {
      t = performance.now();
      resolved = await resolveGroups({
        analysis,
        blocks: new Map([...alts].map(([id, a]) => [id, a.blocks])),
        llm: { model: plan.resolve.model, call: link.call },
        cacheDir: plan.resolve.cacheDir,
        evidence: evidenceFor(root, config, sources, bundle, targets),
        ownCode: new Map(targets.map((x) => [x.id, functionText(root, x)])),
        checkPin: async (test, target, altIds) => {
          const r = await runner.check(test, target, altIds.map((a) => Number(a.slice(3))));
          const pf = (ok: boolean) => (ok ? ("pass" as const) : ("fail" as const));
          return { original: pf(r.original), alternatives: Object.fromEntries(altIds.map((a) => [a, pf(r.alternatives.get(Number(a.slice(3)))!)])) };
        },
      });
      lap(timings, "resolve", t);
    }
    const decided = new Map((resolved?.resolutions ?? []).filter((r) => r.kind !== "ask").map((r) => [r.question, r.kind as "keep" | "fix"]));

    const reachedBy = (id: TargetId) => sources.filter((s) => rec.reach.get(s.source.id)?.has(id)).map((s) => s.source.id as string);
    const targetReports: TargetReport[] = targets.map((x) => ({
      id: x.id,
      kind: x.kind,
      hash: x.hash,
      lookup: alts.get(x.id)!.lookup,
      ...(alts.get(x.id)!.generated ? { generated: alts.get(x.id)!.generated } : {}),
      ...(alts.get(x.id)!.error ? { error: alts.get(x.id)!.error } : {}),
      tests: baseline.callers.get(x.id) ?? [],
      sources: reachedBy(x.id),
      alternatives: (blockResults.get(x.id) ?? []).map((_, i) => ({ id: `alt${i + 1}` as AltId, ...statusOf(x.id, i + 1) })),
    }));
    const groups = new Map(analysis.asked.groups.map((gr) => [gr.id, gr]));
    const llm = await link.stats();
    timings.total = Date.now() - plan.startedAt;
    const report: RunReport = {
      format: "specgap/run@1",
      locale,
      alternatives: plan.describe,
      timingsMs: timings,
      llm,
      cache: countLookups(targets.map((x) => alts.get(x.id)!.lookup)),
      tests: { passing: baseline.passing, failing: baseline.failing, skipped: baseline.skipped },
      rules: ruleFiles.map((f) => relative(root, f) || f),
      presets: config.presets ?? [],
      targets: targetReports,
      skipped,
      sources: sources.map((s) => ({ id: s.source.id, inputs: s.inputs.length, reached: [...(rec.reach.get(s.source.id) ?? [])].sort() })),
      harness: { sound: analysis.selfDiff.length === 0, selfDiff: analysis.selfDiff },
      analysis: {
        records: analysis.records.length,
        askedRecords: analysis.records.filter((r) => r.action === "ask" && r.audience !== "internal").length,
        questions: analysis.questions.map((q) => {
          const gr = groups.get(q.group)!;
          return { id: q.id, title: q.title, target: gr.target, alts: gr.alts, inputs: gr.inputs, visibleChars: cpLength(q.visibleText), resolved: decided.get(q.id) ?? null, options: q.options };
        }),
        overBudget: analysis.overBudget,
        escalations: analysis.escalations.map((r) => ({ target: r.target, alt: r.alt, input: r.input, safety: r.safety, rule: r.rule })),
        replay: replayReport,
        internalOnly: analysis.internalOnly,
      },
      resolve: resolved && {
        ...resolved,
        keep: resolved.resolutions.filter((r) => r.kind === "keep").length,
        fix: resolved.resolutions.filter((r) => r.kind === "fix").length,
        ask: resolved.resolutions.filter((r) => r.kind === "ask").length,
      },
      coverage: coverageOf(targetReports, skipped),
    };

    const outDir = resolve(root, plan.out ?? ".specgap/report");
    mkdirSync(outDir, { recursive: true });
    const questions = header(report, MESSAGES[locale]) + renderQuestions(analysis, { replay: replayReport, resolutions: resolved?.resolutions ?? [], coverage: report.coverage });
    writeFileSync(join(outDir, "QUESTIONS.md"), questions);
    writeFileSync(join(outDir, "report.json"), JSON.stringify(report, null, 2) + "\n");
    writeBundle(join(outDir, "bundle.json.gz"), bundle);
    const c = report.cache;
    const comment = runComment(analysis, {
      replay: replayReport,
      resolutions: resolved?.resolutions ?? [],
      coverage: report.coverage,
      values,
      footer: { targets: targets.length, cache: { hit: c.hit + c.unpinned, miss: c.miss, stale: c.stale }, calls: report.llm?.calls ?? null, inputs: bundle.inputs.length, ms: timings.total },
    });
    writeFileSync(join(outDir, "comment.json"), JSON.stringify(comment, null, 2) + "\n");
    return { report, analysis, replay: replayReport, questions, outDir };
  } finally {
    await runner.close();
  }
}

export interface ReplayOptions {
  root: string;
  config?: string;
  out?: string;
  rules?: string;
  /** The language of REPLAY.md and the comment, over the config's `locale`. Default `en`. */
  locale?: Locale;
  /** Only these input sources. Default: all of them. */
  sources?: readonly string[];
}

export interface ReplayRunReport {
  format: "specgap/replay@1";
  timingsMs: Record<string, number>;
  sources: { id: string; inputs: number }[];
  /** The original ran twice on every input; an input whose output changed makes the findings suspect. */
  harness: { sound: boolean; selfDiff: { source: string; input: string }[] };
  replay: ReplayReport;
}

export interface ReplayResult {
  report: ReplayRunReport;
  markdown: string;
  outDir: string;
  values: CommentValues;
}

/** What the executor needs for a replay, decided in the parent before any of the project's code runs. */
export interface ReplayPlan extends ReplayOptions {
  configPath: string;
  /** Who can read the comment, from the parent's environment: the executor's holds no GitHub variable. */
  reach: Reach;
  /** `Date.now()` when the replay started, in the parent. */
  startedAt: number;
}

/**
 * `specgap replay`: the original code alone on the configured real inputs, checked against the
 * safety floor. No model, no alternatives, no splicing. The config and the project's code run in the
 * executor, as they do in `run`, with the same environment.
 */
export async function replayRun(opts: ReplayOptions): Promise<ReplayResult> {
  const startedAt = Date.now();
  const root = realpathSync(resolve(opts.root));
  const configPath = findConfig(root, opts.config);
  const plan: ReplayPlan = { ...opts, root, configPath, reach: reachOf(), startedAt };
  const env = executorEnv(process.env, staticConfig(configPath).env ?? []);
  const noModel = () => Promise.reject(new Error("replay calls no model"));
  return inExecutor({ kind: "replay", plan }, { call: noModel, stats: async () => null }, env);
}

/** The replay itself. It runs in the executor process, started by `replayRun`. */
export async function executeReplay(plan: ReplayPlan): Promise<ReplayResult> {
  const timings: Record<string, number> = {};
  const { root, configPath } = plan;
  process.chdir(root);
  let t = performance.now();
  const runner = await TestRunner.create(root, new Map());
  lap(timings, "vitestStart", t);
  try {
    const config = parseConfig((await runner.import<{ default: unknown }>(configPath)).default);
    const unknown = (plan.sources ?? []).filter((id) => !config.inputs.some((c) => c.id === id));
    if (unknown.length) throw new UserError(`no input source ${unknown.join(", ")} in specgap.config (it has ${config.inputs.map((c) => c.id).join(", ") || "none"})`);
    const chosen = plan.sources?.length ? config.inputs.filter((c) => plan.sources!.includes(c.id)) : config.inputs;

    t = performance.now();
    const sources: LoadedSource[] = [];
    for (const c of chosen) sources.push(await loadSource(c, root, (abs) => runner.import(abs)));
    lap(timings, "loadInputs", t);
    t = performance.now();
    const rec = await record(sources, new Map(), config.timeoutMs ?? 10_000);
    lap(timings, "record", t);

    t = performance.now();
    const bundle: Bundle = { targets: [], sources: sources.map((s) => s.source), inputs: sources.flatMap((s) => s.inputs), observations: rec.observations };
    const rules = loadRules(...ruleFilesOf(root, config, plan.rules));
    const replayReport = replay(bundle, rules);
    const { selfDiff } = analyze(bundle, rules);
    lap(timings, "analyze", t);
    timings.total = Date.now() - plan.startedAt;

    const report: ReplayRunReport = {
      format: "specgap/replay@1",
      timingsMs: timings,
      sources: sources.map((s) => ({ id: s.source.id, inputs: s.inputs.length })),
      harness: { sound: selfDiff.length === 0, selfDiff },
      replay: replayReport,
    };
    const locale = plan.locale ?? config.locale ?? "en";
    const m = MESSAGES[locale];
    const lines = replayLines(replayReport, locale);
    const markdown = [
      "# specgap replay\n",
      m.replay.intro(report.sources.map((s) => m.run.sourceInputs(code(s.id), s.inputs)).join(m.sep.places) || m.replay.noInputs),
      m.replay.must,
      lines.length ? lines.join("\n") + "\n" : m.doc.none,
      report.harness.sound ? m.replay.sound : m.replay.unsound(selfDiff.length),
    ].join("\n");
    const outDir = resolve(root, plan.out ?? ".specgap/replay");
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "REPLAY.md"), markdown);
    writeFileSync(join(outDir, "replay.json"), JSON.stringify(report, null, 2) + "\n");
    const values = commentValues(plan.reach, config.redactComment);
    const comment = replayComment(replayReport, {
      lines: values === "hidden" ? replayLines(replayReport, locale, true) : lines,
      unsound: selfDiff.length,
      footer: { inputs: bundle.inputs.length, ms: timings.total },
      locale,
      values,
    });
    writeFileSync(join(outDir, "comment.json"), JSON.stringify(comment, null, 2) + "\n");
    return { report, markdown, outDir, values };
  } finally {
    await runner.close();
  }
}

const countLookups = (ls: readonly Alternatives["lookup"][]): RunReport["cache"] => {
  const c: RunReport["cache"] = { hit: 0, unpinned: 0, miss: 0, stale: 0 };
  for (const l of ls) c[l]++;
  return c;
};

const MAX_ORACLE_INPUTS = 3;

/** Evidence per group: the target's file, the configured docs and call sites (read once per target), and oracle output. */
function evidenceFor(root: string, config: SpecgapConfig, sources: readonly LoadedSource[], bundle: Bundle, targets: readonly ChangedTarget[]) {
  const files = new Map<TargetId, Evidence[]>();
  const byId = new Map(targets.map((x) => [x.id, x]));
  return async (g: { target: TargetId; sources: readonly string[]; alts: readonly AltId[] }, records: readonly { input: InputId; tier: string }[]): Promise<Evidence[]> => {
    let own = files.get(g.target);
    if (!own) files.set(g.target, (own = gatherEvidence(root, byId.get(g.target)!, config.resolve?.docs ?? [])));
    const oracles: Evidence[] = [];
    for (const src of sources) {
      if (!g.sources.includes(src.source.id)) continue;
      const call = await oracleCall(src.config);
      if (!call) continue;
      // Real inputs first, in record order.
      const ids = [...new Set([...records].sort((a, b) => Number(b.tier === "real") - Number(a.tier === "real")).map((r) => r.input))].slice(0, MAX_ORACLE_INPUTS);
      const inputs = src.inputs.filter((i) => ids.includes(i.id));
      oracles.push(await oracleEvidence(src, call, inputs, bundle, g.target, ["orig", ...g.alts] as VariantLabel[], config.timeoutMs ?? 10_000));
    }
    return [...own, ...oracles];
  };
}

/** What the run looked at, before the questions: a reader needs it to trust or doubt the silence. */
function header(r: RunReport, m: Messages): string {
  const t = m.run;
  const lines = ["<!-- specgap run -->", t.heading];
  const alts = r.targets.flatMap((x) => x.alternatives);
  const pass = alts.filter((a) => a.status === "test-pass").length;
  lines.push(t.targets(r.targets.length, alts.length, pass, r.alternatives));
  lines.push(t.tests(r.tests.passing.length, r.tests.failing.map(code), r.tests.skipped.map(code)));
  lines.push(t.inputs(r.sources.map((s) => t.sourceInputs(code(s.id), s.inputs)).join(m.sep.places) || t.noInputs));
  const noInputs = r.targets.filter((x) => x.alternatives.some((a) => a.status === "test-pass") && !x.sources.length).map((x) => code(x.id));
  if (noInputs.length) lines.push(t.unreached(noInputs.join(", ")));
  const untested = r.targets.filter((x) => !x.tests.length && x.alternatives.length).map((x) => code(x.id));
  if (untested.length) lines.push(t.untested(untested.join(", ")));
  const allFailed = r.targets.filter((x) => x.alternatives.length && !x.alternatives.some((a) => a.status === "test-pass")).map((x) => code(x.id));
  if (allFailed.length) lines.push(t.allFailed(allFailed.join(", ")));
  const c = r.cache;
  lines.push(t.cache(c.hit + c.unpinned, c.miss, c.stale) + (r.llm ? t.calls(code(r.llm.model), r.llm.backend, r.llm.calls.generate, r.llm.calls.resolve, r.llm.failed) : ""));
  // What the model wrote and the errors it caused are not specgap's text either.
  const problems = r.targets.filter((x) => x.generated?.problems.length).map((x) => `${code(x.id)}: ${x.generated!.problems.map(code).join("; ")}`);
  if (problems.length) lines.push(t.problems(problems.join(" / ")));
  const noAlts = r.targets.filter((x) => !x.alternatives.length).map((x) => t.reason(code(x.id), x.error ? code(x.error) : x.lookup === "stale" ? t.staleEntry : t.noneGenerated));
  if (noAlts.length) lines.push(t.noAlternatives(noAlts.join(", ")));
  if (r.skipped.length) lines.push(t.skipped(r.skipped.map((s) => t.reason(code(`${s.file}${s.name ? `#${s.name}` : ""}`), s.reason)).join(", ")));
  lines.push(r.harness.sound ? t.sound : t.unsound(r.harness.selfDiff.length));
  return lines.join("\n") + "\n\n";
}
