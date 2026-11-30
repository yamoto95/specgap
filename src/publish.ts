import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { AnswerableReport } from "./answer.ts";
import { readComment } from "./comment.ts";

// Who can read what a run publishes. On a public repository the pull request comment and the job log
// are public, and the workflow artifact is open to anyone signed in to GitHub, so real input and output
// values stay out of them unless the user says otherwise. The visibility comes from the event payload
// GitHub Actions writes to GITHUB_EVENT_PATH, never from an API call. A run with no event is a local run:
// its files stay on the machine, with every value in them.

/** `local`: no Actions job, nothing is published. `unknown`: an Actions job whose event does not say. */
export type Reach = "local" | "private" | "internal" | "public" | "unknown";

export function reachOf(env: NodeJS.ProcessEnv = process.env): Reach {
  const path = env.GITHUB_EVENT_PATH;
  if (!path) return env.GITHUB_ACTIONS === "true" ? "unknown" : "local";
  let repo: { private?: unknown; visibility?: unknown } | undefined;
  try {
    repo = (JSON.parse(readFileSync(path, "utf8")) as { repository?: typeof repo } | null)?.repository;
  } catch {
    return "unknown";
  }
  // A sign of public wins over a sign of private; anything else is unknown.
  if (repo?.private === false || repo?.visibility === "public") return "public";
  if (repo?.visibility === "internal") return "internal";
  if (repo?.private === true || repo?.visibility === "private") return "private";
  return "unknown";
}

/** Only the repository's members, or nobody but this machine, read what goes to `reach`. */
const closed = (reach: Reach) => reach === "local" || reach === "private" || reach === "internal";

/** What the comment does with real values: hides them, shows them where the repository is closed, or shows them because specgap.config said so. */
export type CommentValues = "hidden" | "shown" | "opt-in";

/** `redactComment` in specgap.config decides when it is set; otherwise the values show only where the repository is closed. */
export function commentValues(reach: Reach, redactComment: boolean | undefined): CommentValues {
  if (redactComment !== undefined) return redactComment ? "hidden" : "opt-in";
  return closed(reach) ? "shown" : "hidden";
}

/** The comment step's own check, whatever wrote comment.json: values the user did not opt in to go only where the repository is closed. */
export const mayPost = (values: CommentValues, reach: Reach) => values !== "shown" || closed(reach);

/** `upload-values` of the action: `auto` uploads files with real values only where the repository is closed. */
export const UPLOAD_VALUES = ["auto", "true", "false"] as const;
export type UploadValues = (typeof UPLOAD_VALUES)[number];
export const uploadsValues = (choice: UploadValues, reach: Reach) => choice === "true" || (choice === "auto" && closed(reach));

/** The files of a run's output directory that hold real values. */
const VALUE_FILES = ["QUESTIONS.md", "report.json", "REPLAY.md", "replay.json"];

/**
 * Copies into `to/<name of each from>` the files of `from` that may be uploaded: an allowlist, so a file
 * this list does not name never leaves the runner. comment.json goes when its values are hidden, the
 * other reports when `values`, bundle.json.gz when `bundle`. Without values, report.json is replaced by
 * the part `rules answer` reads, so the owner can still answer from the artifact. Returns the copied paths.
 */
export function stageArtifact(from: readonly string[], to: string, opts: { values: boolean; bundle: boolean }): string[] {
  const staged: string[] = [];
  for (const dir of from) {
    if (!existsSync(dir)) continue;
    const out = join(to, basename(dir));
    const put = (name: string, write: (dest: string) => void) => {
      mkdirSync(out, { recursive: true });
      write(join(out, name));
      staged.push(join(basename(dir), name));
    };
    const comment = readComment(dir);
    if (comment && (opts.values || comment.values === "hidden")) put("comment.json", (d) => copyFileSync(join(dir, "comment.json"), d));
    for (const name of [...(opts.values ? VALUE_FILES : []), ...(opts.bundle ? ["bundle.json.gz"] : [])]) {
      if (existsSync(join(dir, name))) put(name, (d) => copyFileSync(join(dir, name), d));
    }
    if (!opts.values && existsSync(join(dir, "report.json"))) {
      const report = JSON.parse(readFileSync(join(dir, "report.json"), "utf8")) as AnswerableReport;
      const answerable: AnswerableReport & { format: string } = {
        format: "specgap/answers@1",
        analysis: { questions: report.analysis.questions.map(({ id, title, target, options }) => ({ id, title, target, options })) },
      };
      put("report.json", (d) => writeFileSync(d, JSON.stringify(answerable, null, 2) + "\n"));
    }
  }
  return staged.sort();
}
