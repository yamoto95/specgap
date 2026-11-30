import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { UserError } from "./errors.ts";
import { MESSAGES, type Messages } from "./messages.ts";
import type { CommentValues, Reach } from "./publish.ts";
import { coverageLine, noQuestions, questionSections } from "./questions.ts";
import { LOCALES, type AnalysisReport, type Coverage, type Locale, type ReplayReport, type Resolution } from "./types.ts";

// The pull request comment: must-fix findings, auto-decided groups, the questions in their short
// format, and a footer with cache hits, model calls and time. One comment per pull request, found
// again by its marker and edited in place.

export const COMMENT_MARKER = "<!-- specgap:pr-comment -->";
export const COMMENT_FORMAT = "specgap/comment@1";
/** GitHub refuses comment bodies over 65,536 characters; the rest is room for the line the `comment` command may add. */
const MAX_BODY = 60_000;

export const VERSION = (createRequire(import.meta.url)("../package.json") as { version: string }).version;

/** What `run` and `replay` leave for the `comment` command: the body, and the count `--fail-on safety` reads. */
export interface CommentFile {
  format: typeof COMMENT_FORMAT;
  /** The body's language, for the line the `comment` command adds when the run failed. */
  locale: Locale;
  body: string;
  /** Whether the body shows real input and output values, and why. The `comment` command reads it before it posts. */
  values: CommentValues;
  /** Safety escalations plus replay findings. */
  safety: number;
}

/** The comment.json in `dir`, or null. A file that does not say its values are hidden counts as showing them. */
export function readComment(dir: string): CommentFile | null {
  const p = join(resolve(dir), "comment.json");
  if (!existsSync(p)) return null;
  const c = JSON.parse(readFileSync(p, "utf8")) as CommentFile;
  if (c.format !== COMMENT_FORMAT || !LOCALES.includes(c.locale)) throw new UserError(`${p} is not a ${COMMENT_FORMAT} file`);
  return { ...c, values: c.values === "hidden" || c.values === "opt-in" ? c.values : "shown" };
}

/**
 * The first lines that fit in `room` characters, joined by newlines, with a last line saying how many are
 * left out. Every line ends where it starts: no code span or fence crosses a line break.
 */
function fitting(lines: readonly string[], room: number, more: (k: number) => string): string[] {
  if (lines.reduce((n, l) => n + l.length + 1, 0) <= room) return [...lines];
  const reserve = more(lines.length).length + 1;
  let used = 0;
  let k = 0;
  while (k < lines.length && used + lines[k]!.length + 1 + reserve <= room) used += lines[k++]!.length + 1;
  return [...lines.slice(0, k), more(lines.length - k)];
}

export interface Footer {
  targets?: number;
  cache?: { hit: number; miss: number; stale: number };
  calls?: { generate: number; resolve: number } | null;
  inputs: number;
  ms: number;
}

function footer(f: Footer, locale: Locale): string {
  const c = MESSAGES[locale].comment;
  const parts = [
    `specgap ${VERSION}`,
    ...(f.targets !== undefined ? [c.targets(f.targets)] : []),
    c.inputs(f.inputs),
    ...(f.cache ? [c.cache(f.cache.hit, f.cache.miss, f.cache.stale)] : []),
    f.calls === undefined ? c.replayOnly : f.calls ? c.calls(f.calls.generate, f.calls.resolve) : c.noCalls,
    c.seconds((f.ms / 1000).toFixed(1)),
  ];
  return `<sub>${parts.join(" · ")}</sub>`;
}

/** The comment for a full run. Questions keep their `## Qn.` headings and `<details>` blocks. */
export function runComment(analysis: AnalysisReport, opts: { replay: ReplayReport; resolutions: readonly Resolution[]; coverage?: Coverage; values?: CommentValues; footer: Footer }): CommentFile {
  const { locale } = analysis;
  const m = MESSAGES[locale];
  const c = m.comment;
  const values = opts.values ?? "shown";
  const redact = values === "hidden";
  const sec = questionSections(analysis, { ...opts, redact });
  const none = m.doc.none;
  const cov = coverageLine(m, opts.coverage);
  const top = [COMMENT_MARKER, "## specgap\n", ...(redact ? [c.redacted] : []), ...(cov ? [cov] : []), c.must];
  const kept = sec.kept.length ? [c.kept, sec.kept.join("\n") + "\n"] : [];
  const asked = sec.asked.length ? c.questions(sec.asked.length, c.answerHint) : noQuestions(m, c.noQuestions, opts.coverage);
  const tail: string[] = [];
  if (sec.ignored.length || sec.proposals.length) {
    tail.push(c.tailSummary);
    if (sec.ignored.length) tail.push(c.ignored, sec.ignored.join("\n") + "\n");
    if (sec.proposals.length) tail.push(c.proposals, sec.proposals.join("\n") + "\n");
    tail.push("</details>\n");
  }
  const foot = footer(opts.footer, locale);

  // Within GitHub's limit: first without the details blocks, then with fewer questions, then without the
  // auto-decided groups and what was not asked, and last with fewer must-fix lines.
  const compose = (n: number, details: boolean, rest: boolean, must: readonly string[] = sec.must) => {
    const text = (q: (typeof sec.asked)[number]) => (redact ? q.redactedText! : q.visibleText) + "\n";
    const qs = sec.asked.slice(0, n).flatMap((q) => (details ? [text(q), q.detailsText] : [text(q)]));
    const more = n < sec.asked.length ? [c.moreQuestions(sec.asked.length - n)] : [];
    const left = !rest && (kept.length || tail.length) ? [c.restLeftOut] : [];
    return [...top, must.length ? must.join("\n") + "\n" : none, ...(rest ? kept : left), asked, ...qs, ...more, ...(rest ? tail : []), foot].join("\n");
  };
  let body = compose(sec.asked.length, true, true);
  for (let n = sec.asked.length; body.length > MAX_BODY && n >= 0; n--) body = compose(n, false, true);
  if (body.length > MAX_BODY) body = compose(0, false, false);
  if (body.length > MAX_BODY) {
    const fixed = compose(0, false, false, []).length - none.length;
    body = compose(0, false, false, fitting(sec.must, MAX_BODY - fixed, (k) => c.moreMust(k, "QUESTIONS.md")));
  }
  return { format: COMMENT_FORMAT, locale, body, values, safety: analysis.escalations.filter((r) => r.safety !== null).length + opts.replay.findings.length };
}

/** The comment when only the original was replayed (no model, no alternatives). `lines` are the must-fix lines, hidden values already hidden. */
export function replayComment(replay: ReplayReport, opts: { lines: string[]; unsound: number; footer: Footer; locale: Locale; values?: CommentValues }): CommentFile {
  const { locale } = opts;
  const values = opts.values ?? "shown";
  const c = MESSAGES[locale].comment;
  const compose = (lines: readonly string[]) =>
    [
      COMMENT_MARKER,
      c.replayHeading,
      ...(values === "hidden" ? [c.redacted] : []),
      c.replayIntro(replay.inputsScanned),
      c.replayMust,
      lines.length ? lines.join("\n") + "\n" : MESSAGES[locale].doc.none,
      ...(opts.unsound ? [c.unsound(opts.unsound)] : []),
      footer(opts.footer, locale),
    ].join("\n");
  let body = compose(opts.lines);
  if (body.length > MAX_BODY) {
    const fixed = compose([]).length - MESSAGES[locale].doc.none.length;
    body = compose(fitting(opts.lines, MAX_BODY - fixed, (k) => c.moreMust(k, "REPLAY.md")));
  }
  return { format: COMMENT_FORMAT, locale, body, values, safety: replay.findings.length };
}

/**
 * Says above the heading that a step failed: `replay` when only the replay's comment is left, `run` when
 * the run's own comment is there but a step (generate, or run itself) failed.
 */
export const withRunFailure = (c: CommentFile, left: "replay" | "run" = "replay"): CommentFile => {
  const note = left === "replay" ? MESSAGES[c.locale].comment.runFailed : MESSAGES[c.locale].comment.stepFailed;
  return { ...c, body: c.body.replace(COMMENT_MARKER, `${COMMENT_MARKER}\n${note}`) };
};

/** When no step left a comment file: say so instead of staying silent. */
export const failedComment = (why: keyof Messages["comment"]["why"], locale: Locale): CommentFile => {
  const c = MESSAGES[locale].comment;
  return {
    format: COMMENT_FORMAT,
    locale,
    body: [COMMENT_MARKER, "## specgap\n", c.stopped(c.why[why]), `<sub>specgap ${VERSION}</sub>`].join("\n"),
    values: "hidden",
    safety: 0,
  };
};

/** In place of a comment that shows real values where the repository may be public. Keeps the safety count for `--fail-on`. */
export const withheldComment = (c: CommentFile, reach: Reach): CommentFile => {
  const m = MESSAGES[c.locale].comment;
  return {
    ...c,
    body: [COMMENT_MARKER, "## specgap\n", m.withheld(reach === "public"), `<sub>specgap ${VERSION}</sub>`].join("\n"),
    values: "hidden",
  };
};
