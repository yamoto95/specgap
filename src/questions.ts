import { createHash } from "node:crypto";
import { stringify as stringifyYaml } from "yaml";
import type { Bundle } from "./bundle.ts";
import { cpLength, cpSlice, isObject, pyDumps, short, sortStrings } from "./codec.ts";
import { channelOf, stepNormalized } from "./diff.ts";
import { signatureKey } from "./group.ts";
import { partitionKey } from "./partition.ts";
import { Decoded } from "./records.ts";
import { code, fence } from "./markdown.ts";
import { MESSAGES, type Messages } from "./messages.ts";
import { escapeGlob } from "./rules.ts";
import type {
  Action,
  AltId,
  AnalysisReport,
  Coverage,
  Channel,
  DiffKind,
  Group,
  InputId,
  Locale,
  Observation,
  Partition,
  Question,
  QuestionOption,
  ReplayReport,
  Resolution,
  Rule,
  RuleId,
  RuledRecord,
  Scope,
  SignatureGroup,
  SourceId,
  Value,
  VariantLabel,
} from "./types.ts";

// One question per asked group, with a visible part within the locale's budget. Places are named from
// output paths, not from a per-project vocabulary.

const UNIVERSE_INPUTS = 20;

/** Path segments that only say which channel a place is in. */
const CHANNEL_ROOT: Record<Channel, number> = {
  "return-value": 1,
  "argument-mutation": 1,
  "thrown-error": 0,
  prototype: 1,
  "http-status": 2,
  "response-field": 1,
  "outbound-request": 1,
  "exit-code": 2,
  stdout: 1,
  crash: 0,
};
const OPTIONS: { letter: QuestionOption["letter"]; action: Action; text: (m: Messages, scope: string) => string }[] = [
  { letter: "a", action: "pin", text: (m, s) => m.options.a(s) },
  { letter: "b", action: "escalate", text: (m) => m.options.b },
  { letter: "c", action: "ignore", text: (m) => m.options.c },
];

export interface QuestionInputs {
  bundle: Bundle;
  /** Every ruled record: what else changed on the same runs keeps a place out of "unchanged". */
  records: readonly RuledRecord[];
  /** Visible records left to ask. */
  asked: readonly RuledRecord[];
  askedSigs: readonly SignatureGroup[];
  askedGroups: readonly Group[];
  varKeys: ReadonlyMap<SourceId, ReadonlySet<string>>;
  titles: Readonly<Record<string, string>>;
  locale: Locale;
  redact?: boolean;
}

interface Ctx extends QuestionInputs {
  m: Messages;
  dec: Decoded;
  /** The original's first run per input. */
  orig: ReadonlyMap<InputId, Observation>;
}

// ---- places: coarse locations in an output, named from the path ----

interface Place {
  source: SourceId;
  channel: Channel;
  segs: string[];
}

const segsOf = (path: string): string[] => (path === "<whole>" || path === "" ? [] : path.split("."));
const bare = (seg: string) => seg.replace(/(\[\*\])+$/, "");

/** How a name from the outputs or the config is written: `code` in Markdown, as it is in plain text. */
type Show = (s: string) => string;
const plain: Show = (s) => s;

function placeLabel(p: Place, multiSource: boolean, m: Messages, show: Show): { head: string; tail: string | null; root: boolean } {
  const rel = p.segs.slice(CHANNEL_ROOT[p.channel]).map(bare).filter(Boolean);
  const ch = (multiSource ? `[${show(p.source)}] ` : "") + m.channel[p.channel];
  if (!rel.length) return { head: ch, tail: null, root: true };
  if (rel.length === 1) return { head: ch, tail: rel[0]!, root: true };
  return { head: `${ch} ${show(rel.slice(0, -1).join("."))}`, tail: rel.at(-1)!, root: false };
}

/** "response body (a)", "response body (b)" -> "response body (a, b)" (first-seen order). Output keys are real data, so Markdown shows them as code. */
function compact(places: Place[], multiSource: boolean, m: Messages, show: Show = code): string[] {
  const heads = new Map<string, { root: boolean; tails: string[] }>();
  for (const p of places) {
    const { head, tail, root } = placeLabel(p, multiSource, m, show);
    const h = heads.get(head) ?? { root, tails: [] };
    if (tail !== null && !h.tails.includes(tail)) h.tails.push(tail);
    heads.set(head, h);
  }
  return [...heads].map(([head, { root, tails }]) => (!tails.length ? head : m.place(head, tails.map(show).join(m.sep.items), root)));
}

function channelOfSegs(bundle: Bundle, source: SourceId, segs: string[]): Channel {
  return channelOf(bundle.sources.find((s) => s.id === source)!.entry, segs.map(bare));
}

interface Trie {
  children: Map<string, Trie>;
  end: boolean;
}
const trie = (): Trie => ({ children: new Map(), end: false });
function insert(t: Trie, segs: string[]) {
  let n = t;
  for (const s of segs) {
    let c = n.children.get(s);
    if (!c) n.children.set(s, (c = trie()));
    n = c;
  }
  n.end = true;
}

/** Normalized paths of the leaves of an output (objects and lists of non-scalars are walked). */
function leafPaths(v: Value, varKeys: ReadonlySet<string>, at = "", out: string[] = []): string[] {
  if (isObject(v) && Object.keys(v).length) for (const [k, x] of Object.entries(v)) leafPaths(x, varKeys, stepNormalized(at, k, varKeys), out);
  else if (Array.isArray(v) && v.length && !v.every((x) => x === null || typeof x !== "object")) for (const x of v) leafPaths(x, varKeys, at + "[*]", out);
  else out.push(at);
  return out;
}

/** The coarsest places of the universe that hold no touched path, next to the touched ones. */
function untouched(universe: Trie, touched: Trie): string[][] {
  const out: string[][] = [];
  const walk = (u: Trie, t: Trie, path: string[]) => {
    for (const [seg, uc] of u.children) {
      const tc = t.children.get(seg);
      if (tc?.end) continue;
      if (!tc) out.push([...path, seg]);
      else walk(uc, tc, [...path, seg]);
    }
  };
  if (!touched.end) walk(universe, touched, []);
  return out;
}

function commonPrefix(paths: string[][]): string[] {
  const first = paths[0] ?? [];
  let n = first.length;
  for (const p of paths) {
    let k = 0;
    while (k < n && k < p.length && p[k] === first[k]) k++;
    n = k;
  }
  return first.slice(0, n);
}

// ---- values ----

function parseValue(s: string): Value {
  try {
    return JSON.parse(s) as Value;
  } catch {
    return s;
  }
}

function shortVal(s: string, n: number): string {
  let v = parseValue(s);
  if (Array.isArray(v) && v.length > 6) v = [...v.slice(0, 6), "…"];
  const t = typeof v === "string" ? v : pyDumps(v);
  return cpLength(t) <= n ? t : cpSlice(t, n) + "…";
}

/** For two equal-length lists of strings, only the first element that differs. */
function pickDiff(a: string, b: string, m: Messages): [string, string] {
  const x = parseValue(a);
  const y = parseValue(b);
  if (Array.isArray(x) && Array.isArray(y) && x.length === y.length && [...x, ...y].every((v) => typeof v === "string")) {
    for (let k = 0; k < x.length; k++) {
      if (x[k] !== y[k]) return [m.lineOf(k + 1, (x[k] as string).trim()), m.lineOf(k + 1, (y[k] as string).trim())];
    }
  }
  return [a, b];
}

const altNames = (c: readonly VariantLabel[], m: Messages) => c.map((a) => (a === "orig" ? m.current : a)).join(m.sep.items);
const readablePath = (cpath: string) =>
  cpath
    .split(/\.|\[\d+\]/)
    .filter((x) => x && x !== "ok" && x !== "<whole>")
    .join("›");

function commonGlob(paths: readonly string[]): string {
  const rest = paths.slice(1).map((p) => p.split("."));
  const segs = paths[0]!.split(".").filter((x) => x !== "ok" && rest.every((p) => p.includes(x)));
  return segs.length ? `*${escapeGlob(segs[0]!)}*` : "*";
}

// ---- one question ----

interface Parts {
  /** The title as text (for the report) and as Markdown (for the heading). */
  title: { text: string; md: string };
  changed: Place[];
  unchanged: Place[];
  multiSource: boolean;
  inputsLine: string;
  exampleHead: string;
  /** `raw` is null where the comment hides the value. */
  values: { variants: VariantLabel[]; raw: string | null; prefix: string }[];
  partitionLines: string[];
  scopeText: string;
}

interface Limits {
  partitions: number;
  unchanged: number;
  changes: number;
  width: number;
  title: number;
}

const tail = (n: number, k: number, m: Messages) => (k < n ? [m.more(n - k)] : []);
const withTail = (items: string[], k: number, m: Messages) => [...items.slice(0, k), ...tail(items.length, k, m)];
/** The first k places, compacted, then "N more" for the places left out. */
const placesText = (ps: Place[], k: number, multi: boolean, m: Messages) => [...compact(ps.slice(0, k), multi, m), ...tail(ps.length, k, m)].join(m.sep.places);

function renderVisible(n: number, p: Parts, l: Limits, m: Messages): string {
  // A cut title is code as a whole: cutting the Markdown one could split a code span.
  const title = cpLength(p.title.text) <= l.title ? p.title.md : code(cpSlice(p.title.text, l.title) + "…");
  const h = m.heading;
  const lines = [
    `## Q${n}. ${title}\n`,
    `- ${h.changes}: ${placesText(p.changed, l.changes, p.multiSource, m)}`,
    `- ${h.unchanged}: ${p.unchanged.length ? placesText(p.unchanged, l.unchanged, p.multiSource, m) : m.noOtherOutput}`,
    `- ${h.inputs}: ${p.inputsLine}`,
    `- ${h.example}: ${p.exampleHead}`,
    ...p.values.map((v) => `  - ${v.prefix} = ${v.raw === null ? m.hidden : code(shortVal(v.raw, l.width))}`),
  ];
  if (p.partitionLines.length > 1) {
    lines.push(`- ${h.partitions}:`, ...withTail(p.partitionLines, l.partitions, m).map((x) => `  - ${x}`));
  }
  lines.push(`- ${h.options}:`, ...OPTIONS.map((o) => `  - (${o.letter}) ${o.text(m, p.scopeText)}`));
  return lines.join("\n");
}

/**
 * Trims partition lines, then unchanged places, then changed places, each with an "N more" tail. The first
 * round keeps one item of each (the coarsest split, the nearest places); the second removes those too.
 * Then it narrows the example values and finally the title.
 */
function fitBudget(n: number, p: Parts, m: Messages): string {
  const l: Limits = { partitions: p.partitionLines.length, unchanged: p.unchanged.length, changes: p.changed.length, width: 90, title: cpLength(p.title.text) };
  const shown = p.partitionLines.length > 1;
  for (;;) {
    const text = renderVisible(n, p, l, m);
    if (cpLength(text) <= m.budget) return text;
    if (shown && l.partitions > 1) l.partitions--;
    else if (l.unchanged > 1) l.unchanged--;
    else if (l.changes > 1) l.changes--;
    else if (shown && l.partitions > 0) l.partitions--;
    else if (l.unchanged > 0) l.unchanged--;
    else if (l.changes > 0) l.changes--;
    else if (l.width > 20) l.width -= 10;
    else if (l.title > 20) l.title -= 10;
    else return text;
  }
}

function titleFor(g: Group, titles: Readonly<Record<string, string>>, changes: { text: string[]; md: string[] }, m: Messages): { title: Parts["title"]; given: boolean } {
  for (const [k, t] of Object.entries(titles)) {
    const bar = k.indexOf("|", k.indexOf("#"));
    const target = bar < 0 ? k : k.slice(0, bar);
    const word = bar < 0 ? "" : k.slice(bar + 1);
    if (target === g.target && g.outputPaths.some((p) => p.includes(word))) return { title: { text: t, md: code(t) }, given: true };
  }
  const kinds = g.diffKinds.map((k) => m.diffKind[k]).join(m.sep.kinds);
  const more = Math.max(0, changes.text.length - 1);
  return {
    title: { text: m.title(g.function, changes.text[0] ?? m.defaultPlace, more, kinds), md: m.title(code(g.function), changes.md[0] ?? m.defaultPlace, more, kinds) },
    given: false,
  };
}

function questionFor(n: number, g: Group, recs: RuledRecord[], q: Ctx): Question {
  const { m } = q;
  const id = `Q${n}`;
  const multi = g.sources.length > 1;
  const tier = new Map<InputId, RuledRecord["tier"]>();
  for (const r of recs) if (!tier.has(r.input)) tier.set(r.input, r.tier);

  // Changes: per source and channel, the deepest place every change of this question shares.
  const changedBy = new Map<string, { place: Place; paths: string[][] }>();
  for (const r of recs) {
    const k = `${r.source}|${r.channel}`;
    const e = changedBy.get(k) ?? { place: { source: r.source, channel: r.channel, segs: [] }, paths: [] };
    e.paths.push(segsOf(r.outputPath));
    changedBy.set(k, e);
  }
  const changed = [...changedBy.values()].map((e) => ({ ...e.place, segs: commonPrefix(e.paths) }));

  // Unchanged: places of the original's output that no record of the same runs touched.
  const pairs = new Set(recs.map((r) => `${r.source}|${r.input}|${r.alt}`));
  const unchangedPlaces: Place[] = [];
  for (const source of g.sources) {
    const vk = q.varKeys.get(source) ?? new Set<string>();
    const universe = trie();
    const ids = sortStrings(new Set(recs.filter((r) => r.source === source).map((r) => r.input))).slice(0, UNIVERSE_INPUTS);
    for (const i of ids) {
      const o = q.orig.get(i);
      if (o) for (const p of leafPaths(q.dec.value(o.cmp), vk)) insert(universe, segsOf(p));
    }
    const touched = trie();
    for (const r of q.records) if (r.target === g.target && pairs.has(`${r.source}|${r.input}|${r.alt}`) && r.source === source) insert(touched, segsOf(r.outputPath));
    for (const segs of untouched(universe, touched)) unchangedPlaces.push({ source, channel: channelOfSegs(q.bundle, source, segs), segs });
  }
  // Nearest to the change first, so the budget trims the far places first.
  unchangedPlaces.sort((a, b) => b.segs.length - a.segs.length);
  // The report keeps the places as text; QUESTIONS.md and the comment show their names as code.
  const changes = compact(changed, multi, m);
  const unchanged = compact(unchangedPlaces, multi, m);
  const text = { changes: compact(changed, multi, m, plain), unchanged: compact(unchangedPlaces, multi, m, plain) };

  // Example: one input, preferring a real one, then the place that splits the variants most.
  const cand = new Map<string, RuledRecord[]>();
  for (const r of recs) {
    const k = `${r.source}|${r.input}|${r.concretePath}`;
    cand.set(k, [...(cand.get(k) ?? []), r]);
  }
  let ex = recs.slice(0, 1);
  let best: [number, number, number] = [-1, -1, -1];
  for (const rs of cand.values()) {
    const score: [number, number, number] = [rs[0]!.tier === "real" ? 1 : 0, rs[0]!.partition.length, rs.length];
    if (score[0] > best[0] || (score[0] === best[0] && (score[1] > best[1] || (score[1] === best[1] && score[2] > best[2])))) [ex, best] = [rs, score];
  }
  const first = ex[0]!;
  const pd = first.diffKind === "error-wording-only" ? (a: string, b: string) => pickDiff(a, b, m) : (a: string, b: string): [string, string] => [a, b];
  const nowCls = first.partition.find((c) => c.includes("orig"))!;
  const others = nowCls.filter((v) => v !== "orig");
  const values: { variants: VariantLabel[]; raw: string; prefix: string }[] = [{ variants: [...nowCls], raw: pd(first.originalValue, first.altValue)[0], prefix: m.currentWith(others.join(m.sep.items)) }];
  for (const c of first.partition) {
    if (c.includes("orig")) continue;
    // A variant of this class may have diverged higher up the path; then this place has no record for it.
    const r = ex.find((x) => c.includes(x.alt));
    if (r) values.push({ variants: [...c], raw: pd(r.originalValue, r.altValue)[1], prefix: altNames(c, m) });
  }
  const where = first.label ? (cpLength(first.label) > 60 ? cpSlice(first.label, 60) + "…" : first.label) : first.input;
  const rp = readablePath(first.concretePath);
  const exampleHead = (at: string) => m.example(code(at), rp && code(rp));

  // How the variants split: coarsest first; each new line is a new place where the alternatives split.
  const byP = new Map<string, { partition: Partition; inputs: Set<InputId> }>();
  for (const r of recs) {
    const k = partitionKey(r.partition);
    const e = byP.get(k) ?? { partition: r.partition, inputs: new Set() };
    e.inputs.add(r.input);
    byP.set(k, e);
  }
  const steps = [...byP.values()].sort((a, b) => a.partition.length - b.partition.length || b.inputs.size - a.inputs.size);
  const partitions = steps.map((s) => ({ partition: s.partition, inputs: s.inputs.size, real: [...s.inputs].filter((i) => tier.get(i) === "real").length }));

  const tiers = [...tier.values()];
  const count = (t: string) => tiers.filter((x) => x === t).length;
  const inputsLine = m.inputsLine({ real: count("real"), test: count("test"), synthetic: count("synthetic") }, g.alts);

  // The rules an answer adds. Literal names are escaped so the glob matches only them.
  const file = q.bundle.targets.find((t) => t.id === g.target)!.file;
  const outputPath = g.outputPaths.length === 1 ? escapeGlob(g.outputPaths[0]!) : commonGlob(g.outputPaths);
  const scope: Scope = {
    function: escapeGlob(g.function),
    file: escapeGlob(file),
    ...(multi ? {} : { source: escapeGlob(g.sources[0]!) }),
    channel: g.channels.length === 1 ? g.channels[0]! : "*",
    outputPath,
  };
  const scopeText = m.scope(code(g.function), code(g.outputPaths.length === 1 ? g.outputPaths[0]! : outputPath));
  const matcher = { diffKind: [...g.diffKinds] };
  // One id per target and scope, the same in every run: answering again replaces the entry instead of adding one.
  const ruleId = `O-${g.function.slice(g.function.lastIndexOf(".") + 1)}-${createHash("sha256").update(JSON.stringify({ target: g.target, scope, matcher })).digest("hex").slice(0, 8)}` as RuleId;
  const options: QuestionOption[] = OPTIONS.map((o) => ({
    letter: o.letter,
    text: o.text(m, scopeText),
    rule: {
      id: ruleId,
      statement: m.statement,
      scope,
      kind: "owner",
      matcher,
      action: o.action,
      origin: `question ${id}`,
      status: "active",
    },
  }));

  const { title, given } = titleFor(g, q.titles, { text: text.changes, md: changes }, m);
  const parts: Parts = {
    title,
    changed,
    unchanged: unchangedPlaces,
    multiSource: multi,
    inputsLine,
    exampleHead: exampleHead(where),
    values,
    partitionLines: steps.map((s) => m.partitionLine(s.partition.map((c) => altNames(c, m)).join(m.sep.classes), s.inputs.size)),
    scopeText,
  };
  const visibleText = fitBudget(n, parts, m);
  const redactedText = q.redact ? fitBudget(n, { ...parts, exampleHead: exampleHead(first.input), values: values.map((v) => ({ ...v, raw: null })) }, m) : undefined;

  const d = m.details;
  const detailsText = [
    d.summary,
    d.fn(code(g.function), code(file), g.sources.map(code).join(", ")),
    d.kinds(g.diffKinds.join(", "), g.outputPaths.map(code).join(", ")),
    d.counts(recs.length, tier.size, g.id, g.members.join(", ")),
    d.title(given),
    d.partitions(partitions.map((p) => d.partition(code(partitionKey(p.partition)), p.inputs, p.real)).join("; ")),
    d.changes(changes.join(m.sep.places)),
    d.unchanged(unchanged.join(m.sep.places) || m.noOtherOutput),
    d.rules,
    fence(stringifyYaml(options.map((o) => ruleDoc(o.rule)), { lineWidth: 0, aliasDuplicateObjects: false }), "yaml"),
    "</details>\n",
  ].join("\n");

  return {
    id,
    group: g.id,
    title: title.text,
    titleSource: given ? "given" : "default",
    changes: text.changes,
    unchanged: text.unchanged,
    example: { input: first.input, label: first.label, path: first.concretePath, values: values.map((v) => ({ variants: v.variants, value: shortVal(v.raw, 90) })) },
    partitions,
    options,
    visibleText,
    ...(redactedText === undefined ? {} : { redactedText }),
    detailsText,
  };
}

/** A rule as a rule file writes it. */
export const ruleDoc = (r: Rule) => ({ id: r.id, statement: r.statement, scope: r.scope, kind: r.kind, matcher: r.matcher, action: r.action, origin: r.origin, status: r.status });

export function buildQuestions(q: QuestionInputs): Question[] {
  // Records keep the pipeline's order, so the example a question shows does not depend on group order.
  const groupOf = new Map<string, string>();
  for (const g of q.askedGroups) for (const m of g.members) groupOf.set(m, g.id);
  const groupOfKey = new Map(q.askedSigs.map((s) => [[s.function, s.target, s.source, s.channel, s.outputPath, s.diffKind, partitionKey(s.partition)].join("\u0000"), groupOf.get(s.id)!]));
  const recsOf = new Map<string, RuledRecord[]>();
  for (const r of q.asked) {
    const g = groupOfKey.get(signatureKey(r).join("\u0000"))!;
    recsOf.set(g, [...(recsOf.get(g) ?? []), r]);
  }
  const orig = new Map<InputId, Observation>();
  for (const o of q.bundle.observations) if (o.variant.kind === "original" && o.variant.run === 1 && !orig.has(o.input)) orig.set(o.input, o);
  const ctx: Ctx = { ...q, m: MESSAGES[q.locale], dec: new Decoded(), orig };
  return q.askedGroups.map((g, k) => questionFor(k + 1, g, recsOf.get(g.id) ?? [], ctx));
}

// ---- the document ----

const quoteLine = (q: { file: string; text: string }, m: Messages) => m.quote(code(short(q.text.replace(/\s+/g, " ").trim(), 160)), code(q.file));
/** What the resolver, a rule file or an error said, as code and at most `n` code points: none of it is specgap's own text. */
const said = (s: string, n = 300) => code(short(s, n));
const votesText = (r: Resolution, m: Messages) => m.votes(r.votes.filter((v) => v === r.votes[0]).length, r.votes.length);

/** One auto-keep: the rule, its quotes, and the pin test when it passed its check. */
function keptText(r: Extract<Resolution, { kind: "keep" }>, m: Messages): string {
  const k = m.kept;
  const lines = [k.line(r.question, code(r.function), votesText(r, m), r.rule ? said(r.rule) : m.noRule)];
  for (const q of r.quotes.filter((q) => q.supports === "current")) lines.push(k.evidence(quoteLine(q, m)));
  if (r.pin.status === "verified") {
    const t = r.pin.tried.at(-1)!;
    const fails = Object.entries(t.alternatives).filter(([, v]) => v === "fail").map(([a]) => a);
    lines.push(k.pinVerified(fails.join(m.sep.items)));
    lines.push("", k.pinSummary(r.question), fence(r.pin.test ?? "", "ts"), "</details>\n");
  } else if (r.pin.status === "rejected") {
    const t = r.pin.tried.at(-1)!;
    lines.push(k.pinRejected(t.error ? { kind: "error", error: said(t.error, 120) } : t.original === "fail" ? { kind: "fails-original" } : { kind: "passes-all" }));
  } else lines.push(k.pinNone);
  return lines.join("\n");
}

/** Must-fix lines from the original's replay alone: crashes and safety-floor hits on real inputs. */
export function replayLines(replay: ReplayReport, locale: Locale, redact = false): string[] {
  const m = MESSAGES[locale];
  const found = new Map<string, ReplayReport["findings"]>();
  for (const f of replay.findings) found.set(`${f.rule}|${f.message}`, [...(found.get(`${f.rule}|${f.message}`) ?? []), f]);
  return [...found.values()].map((fs) => {
    const f = fs[0]!;
    const sources = sortStrings(new Set(fs.map((x) => x.source))).map(code).join(", ");
    return m.replayLine(m.safety[f.safety], code(f.rule), fs.length, sources, redact ? m.hidden : said(f.message), code(redact ? f.input : short(f.label || f.input, 120)));
  });
}

/** The parts of a question document, so a PR comment can pick and order them. */
export interface QuestionSections {
  /** Escalations, replay findings and auto-fixes, one markdown line (or block) each. */
  must: string[];
  /** Auto-keeps, one block each. */
  kept: string[];
  /** The questions left to ask, in order. */
  asked: Question[];
  /** What the rules left out, one line per rule and target. */
  ignored: string[];
  /** Rules and policies with status proposal. */
  proposals: string[];
}

export function questionSections(report: AnalysisReport, opts: { replay?: ReplayReport; resolutions?: readonly Resolution[]; redact?: boolean } = {}): QuestionSections {
  const m = MESSAGES[report.locale];
  const resolutions = opts.resolutions ?? [];
  const decided = new Set(resolutions.filter((r) => r.kind !== "ask").map((r) => r.question));
  const must: string[] = [];
  const esc = new Map<string, RuledRecord[]>();
  for (const r of report.escalations) {
    const k = `${r.rule}|${r.target}|${r.safety ?? r.diffKind}`;
    esc.set(k, [...(esc.get(k) ?? []), r]);
  }
  for (const rs of esc.values()) {
    const r = rs[0]!;
    const what = r.safety ? m.safety[r.safety] : m.changesIts(m.diffKind[r.diffKind]);
    const alts = sortStrings(new Set<AltId>(rs.map((x) => x.alt)));
    const [orig, alt] = opts.redact ? [m.hidden, m.hidden] : [code(short(r.originalValue, 80)), code(short(r.altValue, 80))];
    must.push(m.escalation(code(r.function), code(r.file), what, code(r.rule!), new Set(rs.map((x) => x.input)).size, alts.join(m.sep.items), orig, r.alt, alt));
  }
  if (opts.replay) must.push(...replayLines(opts.replay, report.locale, opts.redact));
  for (const r of resolutions) {
    if (r.kind !== "fix") continue;
    must.push(
      m.fix(code(r.function), r.question, votesText(r, m), r.fixTo.join(m.sep.items) || m.noFixTo, r.rule ? said(r.rule) : m.noRule) +
        "\n" +
        r.quotes.filter((q) => q.supports === "alternative").map((q) => m.kept.evidence(quoteLine(q, m))).join("\n"),
    );
  }

  const kept = resolutions.filter((r): r is Extract<Resolution, { kind: "keep" }> => r.kind === "keep").map((r) => keptText(r, m));

  const ignoredBy = new Map<string, RuledRecord[]>();
  for (const r of report.records) {
    if (r.audience === "internal" || r.action !== "ignore") continue;
    const k = `${r.rule}|${r.target}`;
    ignoredBy.set(k, [...(ignoredBy.get(k) ?? []), r]);
  }
  const ignored = [...ignoredBy.values()].map((rs) => {
    const r = rs[0]!;
    const chs = sortStrings(new Set(rs.map((x) => m.channel[x.channel]))).join(m.sep.places);
    return m.ignoredLine(code(r.rule!), code(r.function), chs, rs.length, new Set(rs.map((x) => x.input)).size);
  });

  const { rules, policies } = report.proposals;
  return {
    must,
    kept,
    asked: report.questions.filter((q) => !decided.has(q.id)),
    ignored,
    proposals: [...rules.map((r) => m.proposal(code(r.id), "rule", said(r.statement))), ...policies.map((p) => m.proposal(code(p.id), "policy", said(p.statement)))],
  };
}

/**
 * What to say where there are no questions. With a coverage that left functions out, "no questions" would
 * read as an all-clear, so it names what was compared instead.
 */
export function noQuestions(m: Messages, plain: string, coverage?: Coverage): string {
  if (!coverage?.notCompared.length) return coverage && !coverage.compared ? m.coverage.noTargets : plain;
  return coverage.compared ? m.coverage.noQuestionsOf(coverage.compared) : m.coverage.nothing;
}

/** The line that names what a run did not compare, or "" when it compared every changed function. */
export function coverageLine(m: Messages, coverage?: Coverage): string {
  if (!coverage?.notCompared.length) return "";
  const items = coverage.notCompared.map((u) => m.run.reason(said(u.id, 200), u.detail ? said(u.detail) : m.coverage.reason[u.reason as keyof Messages["coverage"]["reason"]]));
  const list = withTail(items, COVERAGE_ITEMS, m).join(m.sep.places);
  return m.coverage.notCompared(coverage.notCompared.length, coverage.compared + coverage.notCompared.length, list);
}

/** A diff can skip thousands of files; the line names this many and counts the rest. */
const COVERAGE_ITEMS = 20;

export function renderQuestions(report: AnalysisReport, opts: { replay?: ReplayReport; resolutions?: readonly Resolution[]; coverage?: Coverage } = {}): string {
  const m = MESSAGES[report.locale];
  const sec = questionSections(report, opts);
  const md: string[] = [m.doc.title, m.doc.intro];
  const cov = coverageLine(m, opts.coverage);
  if (cov) md.push(cov);
  md.push(m.doc.must);
  md.push(sec.must.length ? sec.must.join("\n") + "\n" : m.doc.none);
  if (sec.kept.length) md.push(m.doc.kept, sec.kept.join("\n") + "\n");
  if (!sec.asked.length) md.push(noQuestions(m, m.doc.noQuestions, opts.coverage));
  for (const q of sec.asked) md.push(q.visibleText + "\n", q.detailsText);
  md.push(m.doc.ignored, sec.ignored.length ? sec.ignored.join("\n") + "\n" : m.doc.none);
  if (sec.proposals.length) md.push(m.doc.proposals, sec.proposals.join("\n") + "\n");
  return md.join("\n");
}
