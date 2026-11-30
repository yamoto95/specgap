// The data shapes every stage reads and writes. The order follows the pipeline:
// Target -> InputSource -> Input -> Alternative -> Observation -> DivergenceRecord
// -> SignatureGroup -> Group -> Rule -> Question -> Resolution.

declare const brand: unique symbol;
type Brand<T, B extends string> = T & { readonly [brand]: B };

/** `${file}#${name}`. */
export type TargetId = Brand<string, "TargetId">;
export type SourceId = Brand<string, "SourceId">;
/** `${source}#${n}`. Unique across all sources. */
export type InputId = Brand<string, "InputId">;
export type RuleId = Brand<string, "RuleId">;
export type AltId = `alt${number}`;
/** A variant as it appears inside one target's partition: the original code or one of its alternatives. */
export type VariantLabel = "orig" | AltId;

/** JSON written by the recorder's tagged codec ({"$u":1} for undefined, {"$o":[...]} for objects, ...). */
export type Encoded = null | boolean | number | string | Encoded[] | { [key: string]: Encoded };

/**
 * A decoded value as the diff engine sees it. Non-JSON values become marker strings
 * ("<undefined>", "<NaN>"), so they compare as scalars.
 */
export type Value = null | boolean | number | string | Value[] | { [key: string]: Value };

export interface Target {
  id: TargetId;
  file: string;
  name: string;
}

/** Who reads an output. `internal` outputs never reach a question. */
export type Audience = "user" | "machine" | "internal";

export type Entry =
  | { kind: "function"; target: TargetId }
  /** `captures` are response fields that record what an external service received. */
  | { kind: "http"; route: string; captures: string[] }
  | { kind: "cli"; command: string };

/** An entry point plus the real inputs that flow through it. */
export interface InputSource {
  id: SourceId;
  entry: Entry;
  audience: Audience;
  audienceByChannel: Partial<Record<Channel, Audience>>;
}

/** `real` = recorded from production data or a real replay, `test` = arguments the test suite passed, `synthetic` = generated. */
export type Tier = "real" | "test" | "synthetic";

export interface Input {
  id: InputId;
  source: SourceId;
  tier: Tier;
  labels: string[];
  /** The encoded argument list. */
  args: Encoded;
}

export type AlternativeStatus = "splice-error" | "type-error" | "test-fail" | "test-pass";

export interface Alternative {
  target: TargetId;
  id: AltId;
  body: string;
  status: AlternativeStatus;
  /** Cache key: sha256 of model id and prompt. */
  promptHash: string;
}

export type Variant =
  /** run 2 is a rerun of the original, used to find nondeterministic outputs. */
  | { kind: "original"; run: 1 | 2 }
  | { kind: "alternative"; target: TargetId; alt: AltId };

/**
 * One run of one variant on one input through one source.
 * `out` keeps every message; `cmp` is the form compared across variants (the recorder may mask fields in it).
 */
export interface Observation {
  source: SourceId;
  input: InputId;
  variant: Variant;
  out: Encoded;
  cmp: Encoded;
}

export type Channel =
  | "return-value"
  | "argument-mutation"
  | "thrown-error"
  | "prototype"
  | "http-status"
  | "response-field"
  | "outbound-request"
  | "exit-code"
  | "stdout"
  | "crash";

export const DIFF_KINDS = [
  "number-format-only",
  "error-wording-only",
  "ordering-only",
  "set-membership",
  "key-presence",
  "value-change",
  "crash",
] as const;
export type DiffKind = (typeof DIFF_KINDS)[number];

export const SAFETY_KINDS = ["crash", "runtime-error", "pollution", "timeout"] as const;
export type SafetyKind = (typeof SAFETY_KINDS)[number];

/** The language of everything specgap writes for a person. CLI output is English in both. */
export const LOCALES = ["en", "ja"] as const;
export type Locale = (typeof LOCALES)[number];

/** Classes of variants whose output is equal at one place, ordered by their first member ("orig" first). */
export type Partition = readonly (readonly VariantLabel[])[];

/** One leaf where an alternative's output differs from the original's on one input. */
export interface DivergenceRecord {
  target: TargetId;
  function: string;
  file: string;
  source: SourceId;
  audience: Audience;
  input: InputId;
  tier: Tier;
  label: string;
  inputPreview: string;
  alt: AltId;
  channel: Channel;
  /** Indices become [*]; keys that hold data (SKUs, ids) become {*}. */
  outputPath: string;
  concretePath: string;
  diffKind: DiffKind;
  typeChanged: boolean;
  safety: SafetyKind | null;
  originalValue: string;
  altValue: string;
  partition: Partition;
  origLen: number | null;
  altLen: number | null;
}

export const ACTIONS = ["ignore", "ask", "escalate", "pin"] as const;
export type Action = (typeof ACTIONS)[number];

export const GUARDS = [
  /** The alternative words two different original messages the same way. */
  "error-template-collapse",
  /** The same alternative changes which items survive a capped list somewhere at this path. */
  "alt-changes-capped-membership",
  /** This list is at the cap AND alt-changes-capped-membership holds. */
  "truncation-membership",
] as const;
export type GuardName = (typeof GUARDS)[number];

export interface Ruling {
  action: Action;
  rule: RuleId | null;
  /** Guards that kept a matching rule from firing. Empty when no rule was blocked. */
  guardTripped: GuardName[];
}

export type RuledRecord = DivergenceRecord & Ruling;

export type RuleKind = "safety" | "owner" | "preset";
export type RuleStatus = "active" | "proposal";

/** Glob patterns; a missing key matches everything. */
export interface Scope {
  function?: string;
  file?: string;
  source?: string;
  channel?: string;
  outputPath?: string;
  audience?: Audience[];
}

/** Every present key must hold (AND); a list matches any of its values (OR). */
export interface Matcher {
  diffKind?: DiffKind[];
  safety?: SafetyKind[];
  typeChanged?: boolean;
  /** Every listed guard must hold. */
  guard?: GuardName[];
  /** The rule does not fire when any listed guard holds. */
  unlessGuard?: GuardName[];
}

export interface Rule {
  id: RuleId;
  statement: string;
  scope: Scope;
  kind: RuleKind;
  matcher: Matcher;
  action: Action;
  origin: string;
  status: RuleStatus;
}

/** Settings that shape grouping rather than single records. They carry the same metadata as rules. */
export interface Policy {
  id: RuleId;
  statement: string;
  kind: RuleKind;
  setting: { mergeAcrossSources: boolean };
  origin: string;
  status: RuleStatus;
}

export interface RuleSet {
  /** Evaluation order: safety, then owner, then preset; file order within a kind. First match wins. */
  rules: Rule[];
  policies: Policy[];
  mergeAcrossSources: boolean;
}

export type GroupStatus = "ignored" | "escalated" | "asked" | "mixed";

/** Records sharing function, source, channel, outputPath, diffKind and partition. */
export interface SignatureGroup {
  id: string;
  target: TargetId;
  function: string;
  source: SourceId;
  channel: Channel;
  outputPath: string;
  diffKind: DiffKind;
  partition: Partition;
  records: number;
  inputs: InputId[];
  real: number;
  test: number;
  alts: AltId[];
  actions: Partial<Record<string, number>>;
  status: GroupStatus;
}

/**
 * One question unit: signature groups of one target joined when they share a partition, or when one
 * partition refines the other at the same outputPath.
 */
export interface Group {
  id: string;
  target: TargetId;
  function: string;
  sources: SourceId[];
  members: string[];
  channels: Channel[];
  outputPaths: string[];
  diffKinds: DiffKind[];
  partitions: Partition[];
  inputs: number;
  real: number;
  test: number;
  alts: AltId[];
}

export interface QuestionOption {
  letter: "a" | "b" | "c";
  text: string;
  rule: Rule;
}

export interface Question {
  id: string;
  group: string;
  title: string;
  titleSource: "given" | "default";
  changes: string[];
  unchanged: string[];
  example: {
    input: InputId;
    label: string;
    path: string;
    values: { variants: VariantLabel[]; value: string }[];
  };
  partitions: { partition: Partition; inputs: number; real: number }[];
  options: QuestionOption[];
  /** The text shown above the details fold, within the locale's budget (600 code points in Japanese, 900 in English). */
  visibleText: string;
  /** visibleText with the example's input and values hidden, when the config asks for a comment without them. */
  redactedText?: string;
  detailsText: string;
}

export interface Quote {
  /** The evidence the quote names: a path relative to the root, or `oracle:<source>`. */
  file: string;
  text: string;
  /** Which behavior the resolver says the quote supports. */
  supports: "current" | "alternative" | "neither";
  /** True only when the text was found verbatim (whitespace collapsed) in what `file` names. */
  verified: boolean;
  /**
   * What says the decision is still open where the quote sits: its own line, the column it is in, or
   * the heading above it. Such a quote cannot decide anything.
   */
  open: string | null;
  /** Whether the quote shares a word with the difference: the function, the output fields, the values or the inputs. */
  onTopic: boolean;
}

export type VoteKind = "auto-keep" | "auto-fix" | "ask";

/** A pin test proposal, run on the original and on the group's alternatives before it is offered. */
export interface PinCheck {
  status: "verified" | "rejected" | "none";
  /** The proposal that passed on the original and failed on at least one alternative. */
  test?: string;
  /** One row per proposal tried, in vote order. */
  tried: { original: "pass" | "fail"; alternatives: Partial<Record<AltId, "pass" | "fail">>; error?: string }[];
}

interface ResolutionBase {
  group: string;
  question: string;
  target: TargetId;
  function: string;
  /** Each answer's verdict after its quotes were checked. Auto needs three of three. */
  votes: VoteKind[];
}

/**
 * What the resolver made of one asked group. `keep` and `fix` need three answers with the same auto
 * verdict, every quote verified, no quote from a place that leaves the decision open, and a supporting
 * quote that mentions the difference. `fix` is reported as must-fix; nothing edits the code.
 */
export type Resolution =
  | (ResolutionBase & { kind: "keep"; quotes: Quote[]; rule: string; reasoning: string; pin: PinCheck })
  | (ResolutionBase & { kind: "fix"; quotes: Quote[]; rule: string; reasoning: string; fixTo: AltId[] })
  | (ResolutionBase & { kind: "ask"; why: string });

/** A safety event of the original code on a real input. No alternative is involved. */
export interface ReplayFinding {
  source: SourceId;
  input: InputId;
  tier: Tier;
  label: string;
  safety: SafetyKind;
  message: string;
  rule: RuleId;
}

/** How often an unlessGuard kept a rule from firing on a record that ended up asked. */
export interface GuardTrip {
  rule: RuleId;
  guard: GuardName;
  records: number;
}

/** Everything the offline pipeline learns from one bundle and one rule set. */
export interface AnalysisReport {
  /** The language the questions are written in; documents built from this report use the same one. */
  locale: Locale;
  records: RuledRecord[];
  /** Inputs where the original's second run differs from its first: outputs there are nondeterministic. */
  selfDiff: { source: SourceId; input: InputId }[];
  /** Over every visible record (audience other than internal). */
  signatureGroups: SignatureGroup[];
  groups: Group[];
  /** Over the visible records the rules left to ask. One question per group. */
  asked: { signatureGroups: SignatureGroup[]; groups: Group[] };
  questions: Question[];
  escalations: RuledRecord[];
  guardTrips: GuardTrip[];
  /** Entries with status proposal. They apply, and every report lists them until the owner confirms them. */
  proposals: { rules: Rule[]; policies: Policy[] };
  /** Alternatives whose every divergence sits in an internal output. */
  internalOnly: { target: TargetId; alt: AltId }[];
  /** Questions whose visible part is longer than the budget even after trimming. */
  overBudget: { question: string; chars: number }[];
}

/** A changed function a run did not compare, and why. */
export interface Uncompared {
  /** A target id, or `file#name` (or `file`) of a skipped change. */
  id: string;
  reason: "error" | "stale" | "miss" | "all-failed" | "unreached" | "skipped";
  /** The error, or why the change was skipped. */
  detail?: string;
}

/** What a run compared. A run that compared nothing is not an all-clear, whatever it found. */
export interface Coverage {
  compared: number;
  notCompared: Uncompared[];
}

export interface ReplayReport {
  /** Distinct source+input pairs with a first original run. */
  inputsScanned: number;
  findings: ReplayFinding[];
}
