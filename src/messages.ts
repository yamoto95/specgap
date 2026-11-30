import type { Channel, DiffKind, Locale, SafetyKind, Uncompared } from "./types.ts";

// Every sentence specgap writes for a person: the questions, QUESTIONS.md, REPLAY.md and the pull
// request comment. One table per locale: a document takes one table, so it cannot mix languages, and a
// string added to one locale is a type error until the other has it too. CLI output stays English.
//
// The string arguments are Markdown already. A value, an error message, what the model or the resolver
// wrote, and a name from the repository or the config come in through `code` or `fence` (markdown.ts),
// so a template never wraps an argument in backticks of its own.

/** Where a pin test ended when it is not offered. */
export type PinRejection = { kind: "error"; error: string } | { kind: "fails-original" } | { kind: "passes-all" };

export interface Messages {
  /**
   * The most code points a question shows above its details fold. On the test fixtures, the same
   * questions ran 1.33 to 1.55 times longer in English than in Japanese, so English gets 900 where
   * Japanese has 600.
   */
  budget: number;
  channel: Record<Channel, string>;
  diffKind: Record<DiffKind, string>;
  /** What the code does, as a predicate: "the original <crashes>". */
  safety: Record<SafetyKind, string>;
  /** Between the places of a list, the items of one place or class of variants, the classes, and the kinds in a title. */
  sep: { places: string; items: string; classes: string; kinds: string };
  /** A place and the last segments of its paths. `root`: nothing sits between the channel and the tails. */
  place: (head: string, tails: string, root: boolean) => string;
  /** The tail of a trimmed list. */
  more: (n: number) => string;
  noOtherOutput: string;
  /** The original, among the variants. */
  current: string;
  /** The first example value: the original and the alternatives that give the same value. */
  currentWith: (others: string) => string;
  /** The first differing line of two lists of lines. */
  lineOf: (k: number, text: string) => string;
  inputsLine: (n: { real: number; test: number; synthetic: number }, alts: string[]) => string;
  example: (where: string, path: string) => string;
  partitionLine: (classes: string, inputs: number) => string;
  heading: { changes: string; unchanged: string; inputs: string; example: string; partitions: string; options: string };
  options: { a: (scope: string) => string; b: string; c: string };
  scope: (fn: string, path: string) => string;
  title: (fn: string, place: string, more: number, kinds: string) => string;
  defaultPlace: string;
  /** The statement of a rule an option adds, until the owner writes one. */
  statement: string;
  details: {
    summary: string;
    fn: (fn: string, file: string, sources: string) => string;
    kinds: (kinds: string, paths: string) => string;
    counts: (records: number, inputs: number, group: string, members: string) => string;
    title: (given: boolean) => string;
    partitions: (list: string) => string;
    partition: (key: string, inputs: number, real: number) => string;
    changes: (list: string) => string;
    unchanged: (list: string) => string;
    rules: string;
  };

  // ---- QUESTIONS.md ----
  doc: { title: string; intro: string; must: string; none: string; noQuestions: string; kept: string; ignored: string; proposals: string };
  votes: (agree: number, total: number) => string;
  quote: (text: string, file: string) => string;
  /** In place of a real value in a comment that hides them. */
  hidden: string;
  noRule: string;
  kept: { line: (q: string, fn: string, votes: string, rule: string) => string; evidence: (quote: string) => string; pinVerified: (fails: string) => string; pinSummary: (q: string) => string; pinRejected: (why: PinRejection) => string; pinNone: string };
  replayLine: (safety: string, rule: string, inputs: number, sources: string, message: string, example: string) => string;
  escalation: (fn: string, file: string, what: string, rule: string, inputs: number, alts: string, orig: string, alt: string, altValue: string) => string;
  changesIts: (kind: string) => string;
  fix: (fn: string, q: string, votes: string, fixTo: string, rule: string) => string;
  noFixTo: string;
  ignoredLine: (rule: string, fn: string, channels: string, records: number, inputs: number) => string;
  proposal: (id: string, kind: "rule" | "policy", statement: string) => string;

  // ---- the run's header and REPLAY.md ----
  run: {
    heading: string;
    targets: (targets: number, alts: number, passed: number, describe: string) => string;
    tests: (passing: number, failing: string[], skipped: string[]) => string;
    inputs: (list: string) => string;
    sourceInputs: (id: string, n: number) => string;
    noInputs: string;
    unreached: (list: string) => string;
    untested: (list: string) => string;
    allFailed: (list: string) => string;
    cache: (hit: number, miss: number, stale: number) => string;
    calls: (model: string, backend: string, generate: number, resolve: number, failed: number) => string;
    problems: (list: string) => string;
    noAlternatives: (list: string) => string;
    staleEntry: string;
    noneGenerated: string;
    skipped: (list: string) => string;
    reason: (what: string, why: string) => string;
    sound: string;
    unsound: (n: number) => string;
  };
  replay: { intro: (list: string) => string; noInputs: string; must: string; sound: string; unsound: (n: number) => string };

  // ---- the pull request comment ----
  comment: {
    targets: (n: number) => string;
    inputs: (n: number) => string;
    cache: (hit: number, miss: number, stale: number) => string;
    replayOnly: string;
    calls: (generate: number, resolve: number) => string;
    noCalls: string;
    seconds: (s: string) => string;
    answerHint: string;
    must: string;
    kept: string;
    questions: (n: number, hint: string) => string;
    noQuestions: string;
    tailSummary: string;
    ignored: string;
    proposals: string;
    moreQuestions: (n: number) => string;
    replayHeading: string;
    replayIntro: (n: number) => string;
    replayMust: string;
    unsound: (n: number) => string;
    runFailed: string;
    /** When a step failed but the run still wrote this comment. */
    stepFailed: string;
    redacted: string;
    /** In place of the auto-decided groups and the tail, when the comment is too long for GitHub. */
    restLeftOut: string;
    /** The last must-fix line of a comment too long for GitHub. `file` lists them all. */
    moreMust: (n: number, file: string) => string;
    /** The comment the `comment` command posts in place of one that shows real values where the repository may be public. */
    withheld: (isPublic: boolean) => string;
    stopped: (why: string) => string;
    why: { "run-failed": string; "no-comment": string };
  };
  /** What a run left unchecked, for the comment and QUESTIONS.md: silence is not safety. */
  coverage: {
    notCompared: (k: number, total: number, list: string) => string;
    nothing: string;
    noQuestionsOf: (compared: number) => string;
    noTargets: string;
    reason: Record<Exclude<Uncompared["reason"], "error" | "skipped">, string>;
  };
}

/** "1 input", "2 inputs". */
const n = (k: number, word: string, plural = `${word}s`) => `${k} ${k === 1 ? word : plural}`;

const en: Messages = {
  budget: 900,
  channel: {
    "return-value": "return value",
    "argument-mutation": "argument mutation",
    "thrown-error": "thrown error",
    prototype: "built-in prototypes",
    "http-status": "HTTP status",
    "response-field": "response",
    "outbound-request": "outbound request",
    "exit-code": "exit code",
    stdout: "stdout",
    crash: "crash",
  },
  diffKind: {
    "number-format-only": "number format",
    "error-wording-only": "error wording",
    "ordering-only": "order",
    "set-membership": "set of items",
    "key-presence": "set of fields",
    "value-change": "value",
    crash: "crash behavior",
  },
  safety: {
    crash: "crashes",
    "runtime-error": "hits a runtime error",
    pollution: "writes to a built-in prototype",
    timeout: "does not finish",
  },
  sep: { places: "; ", items: ", ", classes: " / ", kinds: " and " },
  place: (head, tails) => `${head} (${tails})`,
  more: (k) => `${k} more`,
  noOtherOutput: "(no other output)",
  current: "current",
  currentWith: (others) => `current (original${others ? `, ${others}` : ""})`,
  lineOf: (k, text) => `line ${k}: ${text}`,
  inputsLine: ({ real, test, synthetic }, alts) =>
    [`${real} real`, test ? `${test} test` : "", synthetic ? `${synthetic} synthetic` : ""].filter(Boolean).join(", ") +
    ` input${real + test + synthetic === 1 ? "" : "s"} (${n(alts.length, "alternative")}: ${alts.join(", ")})`,
  example: (where, path) => (path ? `${path} on ${where}` : where),
  partitionLine: (classes, inputs) => `${classes} (${n(inputs, "input")})`,
  heading: { changes: "Changes", unchanged: "Unchanged", inputs: "Happens on", example: "Example", partitions: "How the variants split (finer further down)", options: "Options" },
  options: {
    a: (scope) => `Pin the current behavior (scope: ${scope})`,
    b: "The current behavior is wrong: change it to one of the alternatives (same scope)",
    c: "Either is fine (same scope; differences there are not asked again)",
  },
  scope: (fn, path) => `${fn} at ${path}`,
  title: (fn, place, more, kinds) => `${fn}: which ${kinds} is right for ${place}${more ? ` and ${n(more, "more place")}` : ""}?`,
  defaultPlace: "the output",
  statement: "(the owner's answer, in one sentence)",
  details: {
    summary: "<details><summary>Details (machine-generated)</summary>\n",
    fn: (fn, file, sources) => `- Function: ${fn} (${file}), entry: ${sources}`,
    kinds: (kinds, paths) => `- Difference kinds: ${kinds}; output paths: ${paths}`,
    counts: (records, inputs, group, members) => `- ${n(records, "record")}, ${n(inputs, "input")}, group ${group} (${members})`,
    title: (given) => `- Title: ${given ? "given (titles)" : "the default"}`,
    partitions: (list) => `- Splits (per input, the variants with equal output together): ${list}`,
    partition: (key, inputs, real) => `${key} ${n(inputs, "input")} (${real} real)`,
    changes: (list) => `- Changes (all): ${list}`,
    unchanged: (list) => `- Unchanged (all): ${list}`,
    rules: "- The rule each answer adds:\n",
  },

  doc: {
    title: "# specgap: questions for the owner\n",
    intro: "Answer each question with (a), (b) or (c). Each answer adds one rule to your rules file: the one shown under that question's details.\n",
    must: "## First: must fix (these are not questions)\n",
    none: "- None\n",
    noQuestions: "No questions.\n",
    kept: "## Decided automatically (the resolver gave the same answer 3 times out of 3, and every quote was checked against its file. Name the id if you disagree)\n",
    ignored: "## Not asked (a rule left these out. Name the id if you disagree)\n",
    proposals: "## Unconfirmed rules (status: proposal. They apply, and every report lists them until the owner confirms them)\n",
  },
  votes: (agree, total) => `${agree} of ${total}`,
  quote: (text, file) => `${text} (${file})`,
  hidden: "(hidden)",
  noRule: "(the resolver wrote none)",
  kept: {
    line: (q, fn, votes, rule) => `- **${q} ${fn}: keep the current behavior** (${votes}). Rule: ${rule}`,
    evidence: (quote) => `  - Evidence: ${quote}`,
    pinVerified: (fails) => `  - Pin test: passes on the original and fails on ${fails} (checked)`,
    pinSummary: (q) => `<details><summary>Pin test (${q})</summary>\n`,
    pinRejected: (why) =>
      `  - Pin test: not offered, it failed its check (${why.kind === "error" ? `could not run: ${why.error}` : why.kind === "fails-original" ? "it failed on the original" : "it passed on every diverging alternative"})`,
    pinNone: "  - Pin test: none",
  },
  replayLine: (safety, rule, inputs, sources, message, example) =>
    `- **The original ${safety} on real inputs** (rule ${rule}, ${n(inputs, "input")}: ${sources}). ${message}. Example: ${example}. Replay alone found it, with no alternative`,
  escalation: (fn, file, what, rule, inputs, alts, orig, alt, altValue) =>
    `- **${fn} (${file}) ${what} on one side only, the original or an alternative** (rule ${rule}, ${n(inputs, "input")}, alternatives ${alts}). ` +
    `Example: current = ${orig} / ${alt} = ${altValue}`,
  changesIts: (kind) => `changes its ${kind}`,
  fix: (fn, q, votes, fixTo, rule) =>
    `- **${fn} ${q}: the resolver found that the current behavior contradicts the repository** (${votes}). Intended: ${fixTo}. Rule: ${rule}. The code was not changed`,
  noFixTo: "(the resolver named none)",
  ignoredLine: (rule, fn, channels, records, inputs) => `- ${rule}: ${fn} ${channels} (${n(records, "record")}, ${n(inputs, "input")})`,
  proposal: (id, kind, statement) => `- ${id} (${kind}): ${statement}`,

  run: {
    heading: "## What this run looked at\n",
    targets: (targets, alts, passed, describe) => `- ${n(targets, "target function")}, ${n(alts, "alternative")} (${passed} passed the tests). ${describe}`,
    tests: (passing, failing, skipped) =>
      `- Tests: ${passing === 1 ? "1 file passes" : `${passing} files pass`} on the original` +
      (failing.length ? `; ${failing.length === 1 ? "1 file fails on the original and was" : `${failing.length} files fail on the original and were`} not used (${failing.join(", ")})` : "") +
      (skipped.length ? `; ${skipped.length === 1 ? "1 file only skips its tests and was" : `${skipped.length} files only skip their tests and were`} not used (${skipped.join(", ")})` : ""),
    inputs: (list) => `- Inputs: ${list}`,
    sourceInputs: (id, k) => `${id} ${k}`,
    noInputs: "none",
    unreached: (list) => `- **No input reaches** (differences not compared): ${list}`,
    untested: (list) => `- No test calls (the tests did not filter the alternatives): ${list}`,
    allFailed: (list) => `- **Not checked** (no alternative passed the tests, so nothing was compared): ${list}`,
    cache: (hit, miss, stale) => `- Cache: ${hit} hit, ${miss} miss, ${stale} stale`,
    calls: (model, backend, generate, resolve, failed) => `. Model ${model} (${backend}) calls: ${generate} to generate, ${resolve} to resolve${failed ? ` (${failed} failed)` : ""}`,
    problems: (list) => `- Unusable parts of the generated answers: ${list}`,
    noAlternatives: (list) => `- No alternatives: ${list}`,
    staleEntry: "the function changed, so the cached entry was not used",
    noneGenerated: "none",
    skipped: (list) => `- Skipped: ${list}`,
    reason: (what, why) => `${what} (${why})`,
    sound: "- The original gave the same output twice on every input (sound harness)",
    unsound: (k) =>
      `- **Unsound harness**: on ${n(k, "input")} the original's output changed on its second run: times, random values, or state an alternative left behind. The differences below cannot be trusted`,
  },
  replay: {
    intro: (list) => `Ran only the original code on the real inputs (${list}). No model and no alternatives.\n`,
    noInputs: "no inputs",
    must: "## Must fix\n",
    sound: "The original gave the same output twice on every input (sound harness).\n",
    unsound: (k) => `**Unsound harness**: on ${n(k, "input")} the original's output changed on its second run.\n`,
  },

  comment: {
    targets: (k) => n(k, "function"),
    inputs: (k) => n(k, "input"),
    cache: (hit, miss, stale) => `cache ${hit} hit, ${miss} miss, ${stale} stale`,
    replayOnly: "no model (replay only)",
    calls: (generate, resolve) => `model calls: ${generate} to generate, ${resolve} to resolve`,
    noCalls: "model calls: 0",
    seconds: (s) => `${s} s`,
    answerHint: 'Answer with `npx specgap rules answer <Q> <a|b|c> --text "<the rule in one sentence>"`, passing the report.json in this job\'s artifact as `--report`.',
    must: "**Must fix** (these are not questions)\n",
    kept: "**Decided automatically** (the resolver gave the same answer 3 times out of 3, and every quote was checked against its file. Name the id if you disagree)\n",
    questions: (k, hint) => `**${n(k, "question")}.** ${hint}\n`,
    noQuestions: "**No questions.**\n",
    tailSummary: "<details><summary>Not asked, and unconfirmed rules</summary>\n",
    ignored: "Not asked (a rule left these out. Name the id if you disagree)\n",
    proposals: "Unconfirmed rules (status: proposal)\n",
    moreQuestions: (k) => `${n(k, "more question")} in QUESTIONS.md.\n`,
    replayHeading: "## specgap (replay only)\n",
    replayIntro: (k) => `Ran only the original code on ${n(k, "real input")} and looked for safety-floor hits. No alternatives and no questions.\n`,
    replayMust: "**Must fix**\n",
    unsound: (k) => `**Unsound harness**: on ${n(k, "input")} the original's output changed on its second run. Hide times and random values with \`mask\`.\n`,
    runFailed: "> The run that generates alternatives failed, so this comment shows the replay only. The job log says why.\n",
    stepFailed: "> A specgap step failed, so this comment may be incomplete. The job log says why.\n",
    redacted:
      "Real input and output values are hidden in this comment: the repository is public, or the job could not tell, or specgap.config sets `redactComment: true`. The run's QUESTIONS.md and REPLAY.md show them, and the job's artifact holds those only on a private repository or with `upload-values: true`.\n",
    restLeftOut: "The auto-decided groups and the list of what rules left out do not fit in one comment. QUESTIONS.md has them.\n",
    moreMust: (k, file) => `- ${k} more must-fix ${k === 1 ? "finding does" : "findings do"} not fit in one comment. ${file} lists ${k === 1 ? "it" : "them"}.`,
    withheld: (isPublic) =>
      `specgap did not post its report here: the report shows real input and output values, and ${isPublic ? "this repository is public" : "the job's event does not say that this repository is private"}. The step that wrote it did not hide them. Set \`redactComment\` in specgap.config: \`true\` hides the values, \`false\` posts them anyway.\n`,
    stopped: (why) => `specgap stopped before it wrote a report (${why}). See the job log.\n`,
    why: { "run-failed": "run failed", "no-comment": "no comment.json" },
  },
  coverage: {
    notCompared: (k, total, list) => `**Not compared: ${k} of ${n(total, "changed function")}**, so nothing below covers ${k === 1 ? "it" : "them"}: ${list}\n`,
    nothing: "**Nothing was compared**, so there are no questions to show. This is not an all-clear.\n",
    noQuestionsOf: (k) => `**No questions** about the ${n(k, "function")} that ${k === 1 ? "was" : "were"} compared.\n`,
    noTargets: "**No changed function to check.**\n",
    reason: { stale: "the function changed since its cached alternatives were written", miss: "no alternatives", "all-failed": "no alternative passed the tests", unreached: "no input reaches it" },
  },
};

const ja: Messages = {
  budget: 600,
  channel: {
    "return-value": "戻り値",
    "argument-mutation": "渡した引数（書き換えないか）",
    "thrown-error": "投げた例外",
    prototype: "組み込みのプロトタイプ",
    "http-status": "HTTP ステータス",
    "response-field": "応答",
    "outbound-request": "外部への送信",
    "exit-code": "終了コード",
    stdout: "表示",
    crash: "異常終了",
  },
  diffKind: {
    "number-format-only": "数の書き方",
    "error-wording-only": "エラー文の言い方",
    "ordering-only": "並び順",
    "set-membership": "一覧の顔ぶれ",
    "key-presence": "項目の有無",
    "value-change": "中身",
    crash: "異常終了",
  },
  safety: {
    crash: "異常終了する",
    "runtime-error": "実行時エラーになる",
    pollution: "組み込みのプロトタイプを書き換える",
    timeout: "止まらない",
  },
  sep: { places: "、", items: "・", classes: " ／ ", kinds: "・" },
  place: (head, tails, root) => (root ? `${head} ${tails}` : `${head} の ${tails}`),
  more: (k) => `ほか ${k} 件`,
  noOtherOutput: "（ほかの出力は無い）",
  current: "いま",
  currentWith: (others) => `いま（元のコード${others ? "・" + others : ""}）`,
  lineOf: (k, text) => `${k} 行目 ${text}`,
  inputsLine: ({ real, test, synthetic }, alts) =>
    [`実データ ${real} 件`, test ? `テスト ${test} 件` : "", synthetic ? `合成 ${synthetic} 件` : ""].filter(Boolean).join("・") + `（別実装 ${alts.length} 本: ${alts.join("・")}）`,
  example: (where, path) => `${where}${path ? ` の ${path}` : ""}`,
  partitionLine: (classes, inputs) => `${classes}（${inputs} 件）`,
  heading: { changes: "変わる", unchanged: "変わらない", inputs: "起きた入力", example: "例", partitions: "分かれ方（下の行ほど細かく割れる）", options: "選択肢" },
  options: {
    a: (scope) => `いまの動きに固定する（範囲: ${scope}）`,
    b: "いまの動きは直す。別実装のどれかの形にする（範囲: 同じ）",
    c: "どちらでもよい（範囲: 同じ。この範囲の差は今後聞かない）",
  },
  scope: (fn, path) => `${fn} の ${path}`,
  title: (fn, place, more, kinds) => `${fn} の ${place}${more ? ` ほか ${more} か所` : ""}の${kinds}を、どの動きにしますか？`,
  defaultPlace: "出力",
  statement: "（本人の答えの 1 文）",
  details: {
    summary: "<details><summary>詳しく（機械が出した情報）</summary>\n",
    fn: (fn, file, sources) => `- 関数: ${fn}（${file}）、入口: ${sources}`,
    kinds: (kinds, paths) => `- 差の種類: ${kinds}、出力の場所: ${paths}`,
    counts: (records, inputs, group, members) => `- 記録 ${records} 件、入力 ${inputs} 件、グループ ${group}（${members}）`,
    title: (given) => `- 見出しの 1 行: ${given ? "与えられたもの（titles）" : "機械の既定文"}`,
    partitions: (list) => `- 分かれ方（入力ごとに、出力が同じ版をまとめたもの）: ${list}`,
    partition: (key, inputs, real) => `${key} ${inputs} 件（実データ ${real}）`,
    changes: (list) => `- 変わる（全部）: ${list}`,
    unchanged: (list) => `- 変わらない（全部）: ${list}`,
    rules: "- 答えると足されるルール:\n",
  },

  doc: {
    title: "# specgap: 持ち主への質問\n",
    intro: "答えは 1 問ずつ (a)/(b)/(c) から選びます。選ぶと、その問いの「詳しく」にあるルールが 1 件、ルールファイルに足されます。\n",
    must: "## 先に：必ず直すもの（質問ではありません）\n",
    none: "- なし\n",
    noQuestions: "質問はありません。\n",
    kept: "## 自動で決めたもの（判定役が 3 回とも同じ答えで、引用はすべてファイルと照合した。違うと思ったら id を挙げてください）\n",
    ignored: "## 聞かなかったもの（ルールで外した。違うと思ったら、その id を挙げてください）\n",
    proposals: "## 未確定のルール（status: proposal。当てていますが、持ち主が確かめるまで毎回ここに並べます）\n",
  },
  votes: (agree, total) => `${total} 回中 ${agree} 回`,
  quote: (text, file) => `${text}（${file}）`,
  hidden: "（伏せた）",
  noRule: "（判定役は書かなかった）",
  kept: {
    line: (q, fn, votes, rule) => `- **${q} ${fn}: いまの動きを保つ**（${votes}）。ルール: ${rule}`,
    evidence: (quote) => `  - 根拠: ${quote}`,
    pinVerified: (fails) => `  - 固定テストの提案: 元のコードで通り、${fails} で落ちることを確かめた`,
    pinSummary: (q) => `<details><summary>固定テスト（${q}）</summary>\n`,
    pinRejected: (why) =>
      `  - 固定テストの提案: 確認に落ちたので付けない（${why.kind === "error" ? `実行できなかった: ${why.error}` : why.kind === "fails-original" ? "元のコードで落ちた" : "差のある別実装のどれでも通った"}）`,
    pinNone: "  - 固定テストの提案: なし",
  },
  replayLine: (safety, rule, inputs, sources, message, example) =>
    `- **元のコードが実入力で${safety}**（ルール ${rule}、入力 ${inputs} 件: ${sources}）。${message}。例: ${example}。別実装は要らない（再生だけで出た）`,
  escalation: (fn, file, what, rule, inputs, alts, orig, alt, altValue) =>
    `- **${fn}（${file}）で、元のコードか別実装の片方だけが${what}**（ルール ${rule}、入力 ${inputs} 件、別実装 ${alts}）。` + `例: いま = ${orig} ／ ${alt} = ${altValue}`,
  changesIts: (kind) => `${kind}が変わる`,
  fix: (fn, q, votes, fixTo, rule) => `- **${fn} の ${q}: 判定役が、いまの動きはリポジトリの記述と食い違うと決めた**（${votes}）。意図に合う形: ${fixTo}。ルール: ${rule}。コードは書き換えていない`,
  noFixTo: "（判定役は挙げなかった）",
  ignoredLine: (rule, fn, channels, records, inputs) => `- ${rule}: ${fn} の ${channels}（記録 ${records} 件・入力 ${inputs} 件）`,
  proposal: (id, kind, statement) => `- ${id}（${kind === "rule" ? "ルール" : "方針"}）: ${statement}`,

  run: {
    heading: "## この実行で見たもの\n",
    targets: (targets, alts, passed, describe) => `- 対象 ${targets} 関数、別実装 ${alts} 本（テストを通った ${passed} 本）。${describe}`,
    tests: (passing, failing, skipped) =>
      `- テスト: 元のコードで通る ${passing} ファイル${failing.length ? `、元のコードで落ちるので使わない ${failing.length} ファイル（${failing.join(", ")}）` : ""}` +
      (skipped.length ? `、テストがすべて飛ばされるので使わない ${skipped.length} ファイル（${skipped.join(", ")}）` : ""),
    inputs: (list) => `- 実入力: ${list}`,
    sourceInputs: (id, k) => `${id} ${k} 件`,
    noInputs: "なし",
    unreached: (list) => `- **実入力なし**（差を見ていない）: ${list}`,
    untested: (list) => `- 呼ぶテストが無い（別実装はテストで絞れていない）: ${list}`,
    allFailed: (list) => `- **確かめていない**（テストを通った別実装が無いので何も比べていない）: ${list}`,
    cache: (hit, miss, stale) => `- キャッシュ: 当たり ${hit}・外れ ${miss}・古い ${stale}`,
    calls: (model, backend, generate, resolve, failed) => `。モデル ${model}（${backend}）の呼び出し: 生成 ${generate} 回・判定 ${resolve} 回${failed ? `（失敗 ${failed} 回）` : ""}`,
    problems: (list) => `- 生成の答えで使えなかったもの: ${list}`,
    noAlternatives: (list) => `- 別実装が無い: ${list}`,
    staleEntry: "関数が変わったのでキャッシュは使わない",
    noneGenerated: "別実装なし",
    skipped: (list) => `- 対象外: ${list}`,
    reason: (what, why) => `${what}（${why}）`,
    sound: "- 元のコードは全入力で 2 回とも同じ出力（ハーネスは健全）",
    unsound: (k) => `- **ハーネスが不健全**: 元のコードの出力が 2 回目に変わった入力が ${k} 件ある。時刻・乱数か、別実装が残した状態。下の差は信用できない`,
  },
  replay: {
    intro: (list) => `元のコードだけを実入力で動かした（${list}）。モデルと別実装は使っていない。\n`,
    noInputs: "入力なし",
    must: "## 必ず直すもの\n",
    sound: "元のコードは全入力で 2 回とも同じ出力（ハーネスは健全）。\n",
    unsound: (k) => `**ハーネスが不健全**: 元のコードの出力が 2 回目に変わった入力が ${k} 件ある。\n`,
  },

  comment: {
    targets: (k) => `対象 ${k} 関数`,
    inputs: (k) => `実入力 ${k} 件`,
    cache: (hit, miss, stale) => `キャッシュ 当たり ${hit}・外れ ${miss}・古い ${stale}`,
    replayOnly: "モデルは使わない（再生だけ）",
    calls: (generate, resolve) => `モデルの呼び出し 生成 ${generate}・判定 ${resolve}`,
    noCalls: "モデルの呼び出し 0",
    seconds: (s) => `${s} 秒`,
    answerHint: "答えは `npx specgap rules answer <Q> <a|b|c> --text \"<ルールの 1 文>\"`（このジョブの artifact の report.json を `--report` に渡す）。",
    must: "**必ず直すもの**（質問ではありません）\n",
    kept: "**自動で決めたもの**（判定役が 3 回とも同じ答えで、引用はすべてファイルと照合した。違うと思ったら id を挙げてください）\n",
    questions: (k, hint) => `**質問 ${k} 問**。${hint}\n`,
    noQuestions: "**質問はありません。**\n",
    tailSummary: "<details><summary>聞かなかったもの・未確定のルール</summary>\n",
    ignored: "聞かなかったもの（ルールで外した。違うと思ったら、その id を挙げてください）\n",
    proposals: "未確定のルール（status: proposal）\n",
    moreQuestions: (k) => `ほか ${k} 問は QUESTIONS.md にあります。\n`,
    replayHeading: "## specgap（再生だけ）\n",
    replayIntro: (k) => `元のコードだけを実入力 ${k} 件で動かし、安全の床に当たるものを探しました。別実装と質問はありません。\n`,
    replayMust: "**必ず直すもの**\n",
    unsound: (k) => `**ハーネスが不健全**: 元のコードの出力が 2 回目に変わった入力が ${k} 件ある。時刻・乱数を \`mask\` で伏せてください。\n`,
    runFailed: "> 別実装を作る実行（run）が失敗したので、再生の結果だけを出しています。理由はジョブのログにあります。\n",
    stepFailed: "> specgap のステップが失敗したので、このコメントは欠けているかもしれません。理由はジョブのログにあります。\n",
    redacted:
      "このコメントでは実入力と出力の値を伏せています。リポジトリが公開か、公開かどうかをジョブが確かめられなかったか、specgap.config の `redactComment` が `true` だからです。値は実行が書いた QUESTIONS.md と REPLAY.md にあります。ジョブの artifact にそれらが入るのは、非公開のリポジトリか `upload-values: true` のときだけです。\n",
    restLeftOut: "自動で決めたものと、ルールで外したものの一覧は、1 つのコメントに収まりません。QUESTIONS.md にあります。\n",
    moreMust: (k, file) => `- 必ず直すものがほかに ${k} 件ありますが、1 つのコメントに収まりません。${file} にあります。`,
    withheld: (isPublic) =>
      `specgap はここに報告を載せませんでした。報告は実入力と出力の値を含み、${isPublic ? "このリポジトリは公開です" : "このリポジトリが非公開だとはジョブのイベントに書かれていません"}。報告を書いたステップは値を伏せていませんでした。specgap.config の \`redactComment\` を \`true\` にすると値を伏せ、\`false\` にするとそのまま載せます。\n`,
    stopped: (why) => `specgap は報告を作る前に止まりました（${why}）。ジョブのログを見てください。\n`,
    why: { "run-failed": "run が失敗した", "no-comment": "comment.json が無い" },
  },
  coverage: {
    notCompared: (k, total, list) => `**比べていない関数: 変わった ${total} 個のうち ${k} 個**。以下はこれらを含みません: ${list}\n`,
    nothing: "**何も比べていません**。だから質問も出ません。問題が無いという意味ではありません。\n",
    noQuestionsOf: (k) => `**比べた ${k} 個の関数について、質問はありません。**\n`,
    noTargets: "**確かめられる変更された関数はありません。**\n",
    reason: { stale: "キャッシュの別実装を書いた後で関数が変わった", miss: "別実装が無い", "all-failed": "テストを通った別実装が無い", unreached: "実入力が届かない" },
  },
};

export const MESSAGES: Record<Locale, Messages> = { en, ja };
