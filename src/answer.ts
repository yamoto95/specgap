import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isMap, isSeq, parse as parseYaml, parseDocument, type YAMLSeq } from "yaml";
import { UserError } from "./errors.ts";
import { ruleDoc } from "./questions.ts";
import { parseRules } from "./rules.ts";
import type { RunReport } from "./run.ts";
import type { QuestionOption, Rule } from "./types.ts";

// `specgap rules answer`: the owner answers a question with (a), (b) or (c), and the rule that
// option names goes into the owner's rules file. Rules cover a scope, not a case, so the next run
// stops asking about every difference in that scope.

export interface Answer {
  question: string;
  letter: QuestionOption["letter"];
  /** The owner's own sentence for the rule. */
  text?: string;
  /** YYYY-MM-DD, written into the rule's origin. */
  date: string;
}

/**
 * The option's rule as an owner rule. Its id names the target's scope, the same in every run, so
 * answering the same question again, with another letter or another sentence, replaces the entry.
 */
/** The part of report.json an answer reads. */
export interface AnswerableReport {
  analysis: { questions: readonly Pick<RunReport["analysis"]["questions"][number], "id" | "title" | "target" | "options">[] };
}

export function answerRule(report: AnswerableReport, a: Answer): Rule {
  const qs = report.analysis.questions;
  const q = qs.find((x) => x.id === a.question);
  if (!q) throw new UserError(`no question ${a.question} in the report; it has ${qs.map((x) => x.id).join(", ") || "none"}`);
  const option = q.options.find((o) => o.letter === a.letter);
  if (!option) throw new UserError(`${a.question} has no option (${a.letter})`);
  return {
    ...option.rule,
    statement: a.text ?? `${q.title} → (${a.letter}) ${option.text}`,
    kind: "owner",
    status: "active",
    origin: `answer (${a.letter}) to ${a.question} "${q.title}" (${q.target}), ${a.date}`,
  };
}

const NEW_FILE = `# Owner rules for specgap. \`specgap rules answer\` adds one entry per answer.
# Edit a statement freely. The entry shape is the one in specgap's rules/default.yml.
rules: []
`;

/** Adds the rule to the YAML file, or replaces the entry with the same id. Comments and other entries stay. */
export function writeRule(file: string, rule: Rule): "added" | "replaced" {
  const doc = parseDocument(existsSync(file) ? readFileSync(file, "utf8") : NEW_FILE);
  if (doc.errors.length) throw new UserError(`${file}: ${doc.errors[0]!.message}`);
  let seq = doc.get("rules");
  if (seq === undefined || seq === null) {
    doc.set("rules", doc.createNode([]));
    seq = doc.get("rules");
  }
  if (!isSeq(seq)) throw new UserError(`${file}: rules must be a list`);
  const items = (seq as YAMLSeq).items;
  (seq as YAMLSeq).flow = false;
  const node = doc.createNode(ruleDoc(rule));
  const at = items.findIndex((n) => isMap(n) && n.get("id") === rule.id);
  if (at >= 0) items[at] = node;
  else items.push(node);
  const text = doc.toString({ lineWidth: 0 });
  // The file must still load the way a run reads it.
  try {
    parseRules(parseYaml(text));
  } catch (e) {
    throw new UserError(`${file} would not load after the answer: ${(e as Error).message}`);
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, text);
  renameSync(`${file}.tmp`, file);
  return at >= 0 ? "replaced" : "added";
}
