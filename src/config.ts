import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { Node, type ObjectLiteralExpression, type SourceFile, type StringLiteral } from "ts-morph";
import { z } from "zod";
import { UserError } from "./errors.ts";
import { parse, release } from "./targets.ts";
import { type Audience, type Channel, LOCALES, type Locale, type Tier } from "./types.ts";

// specgap.config.ts: where real inputs come from, and who reads each entry point's output.
// Parsed with zod at the boundary; the rest of the pipeline reads the typed result.

/** Calls an export of a source file. `export` is a name, or `object.method` for a method of an exported object. */
export interface FunctionEntryConfig {
  kind: "function";
  file: string;
  export: string;
}

export type Handler = (req: Request) => Response | Promise<Response>;

/** Replays requests through a fetch-style handler in the same process. No server, no network. */
export interface HttpEntryConfig {
  kind: "http";
  /** Default method and path, e.g. "POST /api/ask". An input may override both. */
  route: string;
  handler: () => Handler | Promise<Handler>;
}

/** One HTTP input: the single element of an http input's `args`. */
export interface RequestSpec {
  method?: string;
  /** Path and query, e.g. "/orders/1042?lang=en". */
  path?: string;
  headers?: Record<string, string>;
  /** A string is sent as is; anything else is sent as JSON. */
  body?: unknown;
}

export interface InputRow {
  args: unknown[];
  labels?: string[];
  tier?: Tier;
}

/**
 * Where the inputs come from:
 * - a function returning or yielding rows,
 * - `{ jsonl }`: a file of recorded calls, one `{"args": [...], "labels"?: [...], "tier"?: "real"}` per line.
 *   `encoding: "json"` (default) reads args as plain JSON; `"specgap"` reads specgap's tagged codec.
 */
export type Load =
  | (() => Iterable<InputRow> | AsyncIterable<InputRow> | Promise<Iterable<InputRow>>)
  | { jsonl: string; encoding?: "json" | "specgap" };

export interface SourceConfig {
  id: string;
  entry: FunctionEntryConfig | HttpEntryConfig;
  /** Who reads this entry's output. `internal` outputs never become questions. */
  audience: Audience;
  audienceByChannel?: Partial<Record<Channel, Audience>>;
  /** Output paths left out of the comparison, e.g. "ok.body.createdAt". `*` matches any key or index. */
  mask?: string[];
  /** Turns the decoded args of one call into the live args, e.g. to rebuild a context object. Runs before every call. */
  prepare?: (args: unknown[]) => unknown[];
  load: Load;
  /**
   * A reference implementation of this entry, for the resolver: a function taking the same args, or a
   * handler for an http entry. Its output on a group's inputs is compared with the original's and the
   * alternatives', and the result is given to the resolver as evidence it can quote.
   */
  oracle?: () => unknown;
}

/** The opt-in presets that ship in rules/presets/. */
export const PRESETS = ["order-capped-exception", "merge-across-sources"] as const;
export type Preset = (typeof PRESETS)[number];

export interface SpecgapConfig {
  /** Files that git-diff discovery may pick targets from. Globs relative to the root. */
  targets?: { include?: string[]; exclude?: string[] };
  inputs: SourceConfig[];
  /** Test files the run may use, as globs relative to the root. Default: every test file vitest finds. */
  tests?: { include?: string[] };
  /** Owner rule files, read after the bundled defaults. Paths relative to the root. */
  rules?: string[];
  /**
   * Bundled presets that are off by default, by name. Each is a file in rules/presets/ of the package,
   * read before the defaults: "order-capped-exception" asks about more order differences in capped
   * lists, "merge-across-sources" asks one question where two input sources show the same decision.
   */
  presets?: Preset[];
  /** One-line question titles keyed `${targetId}|${word}` (see AnalyzeOptions). */
  titles?: Record<string, string>;
  /** Per call, for calls that return a promise. Default 10 000 ms. */
  timeoutMs?: number;
  /** The language of the questions, QUESTIONS.md, REPLAY.md and the pull request comment. Default `en`; `--locale` overrides it. */
  locale?: Locale;
  /**
   * Whether the pull request comment leaves out real input and output values (the example values, input
   * labels and error texts). `true` always leaves them out, `false` always shows them. Unset, it shows
   * them where a GitHub Actions job's event says the repository is private or internal, and leaves
   * them out in every other GitHub Actions job. Any run outside GitHub Actions, another CI service
   * included, counts as local and shows them. QUESTIONS.md and report.json always hold them.
   */
  redactComment?: boolean;
  /**
   * Environment variables the tests and the code under test need, such as `DATABASE_URL`. `run` and
   * `replay` run them, and the model's alternatives, in a process that gets only PATH, HOME, the locale,
   * temp directories, `NODE_*`, `CI`, a few names that hold no secret (USER, SHELL, TERM, TZ, the color
   * switches) and these names. A list of string literals: it is read before anything runs.
   */
  env?: string[];
  /** What the resolver may quote besides the target's file and its call sites. */
  resolve?: {
    /** Documentation files, as globs relative to the root, e.g. ["README.md", "docs/**\/*.md"]. */
    docs?: string[];
  };
}

export const defineConfig = (c: SpecgapConfig): SpecgapConfig => c;

const fn = <T>(what: string) => z.custom<T>((v) => typeof v === "function", { message: `${what} must be a function` });
const audience = z.enum(["user", "machine", "internal"]);
const channel = z.enum([
  "return-value",
  "argument-mutation",
  "thrown-error",
  "prototype",
  "http-status",
  "response-field",
  "outbound-request",
  "exit-code",
  "stdout",
  "crash",
]);
const ROUTE = /^[A-Z]+ \/\S*$/;

const sourceSchema = z.strictObject({
  id: z.string().regex(/^[^#]+$/, "a source id must not contain #"),
  entry: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("function"), file: z.string().min(1), export: z.string().min(1) }),
    z.strictObject({ kind: z.literal("http"), route: z.string().regex(ROUTE, 'a route is "METHOD /path"'), handler: fn<HttpEntryConfig["handler"]>("handler") }),
  ]),
  audience,
  audienceByChannel: z.partialRecord(channel, audience).optional(),
  mask: z.array(z.string().min(1)).optional(),
  prepare: fn<NonNullable<SourceConfig["prepare"]>>("prepare").optional(),
  load: z.union([
    fn<Extract<Load, (...a: never[]) => unknown>>("load"),
    z.strictObject({ jsonl: z.string().min(1), encoding: z.enum(["json", "specgap"]).optional() }),
  ]),
  oracle: fn<NonNullable<SourceConfig["oracle"]>>("oracle").optional(),
});

const configSchema = z.strictObject({
  targets: z.strictObject({ include: z.array(z.string()).optional(), exclude: z.array(z.string()).optional() }).optional(),
  inputs: z.array(sourceSchema),
  tests: z.strictObject({ include: z.array(z.string()).optional() }).optional(),
  rules: z.array(z.string()).optional(),
  titles: z.record(z.string(), z.string()).optional(),
  timeoutMs: z.number().int().positive().optional(),
  locale: z.enum(LOCALES).optional(),
  presets: z.array(z.enum(PRESETS)).optional(),
  redactComment: z.boolean().optional(),
  env: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "an environment variable name")).optional(),
  resolve: z.strictObject({ docs: z.array(z.string().min(1)).optional() }).optional(),
});

/** Validates a loaded config module's default export. */
export function parseConfig(raw: unknown): SpecgapConfig {
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) {
    const i = parsed.error.issues[0]!;
    throw new UserError(`specgap.config: ${i.path.length ? i.path.join(".") + ": " : ""}${i.message}`);
  }
  const c = parsed.data as SpecgapConfig;
  const seen = new Set<string>();
  for (const s of c.inputs) {
    if (seen.has(s.id)) throw new UserError(`specgap.config: duplicate input source id ${s.id}`);
    seen.add(s.id);
  }
  return c;
}

// ---- the fields read before anything runs ----

/** The config fields specgap needs before it splices or generates anything. */
export interface StaticConfig {
  targets?: { include?: string[]; exclude?: string[] };
  rules?: string[];
  env?: string[];
}

/** Unwraps `defineConfig({...})`, `{...} satisfies SpecgapConfig`, `as`, parentheses and a local `const`. */
function configObject(sf: SourceFile): ObjectLiteralExpression | undefined {
  let e: Node | undefined = sf.getExportAssignment((a) => !a.isExportEquals())?.getExpression();
  for (let guard = 0; e && guard < 10; guard++) {
    if (Node.isObjectLiteralExpression(e)) return e;
    if (Node.isSatisfiesExpression(e) || Node.isAsExpression(e) || Node.isParenthesizedExpression(e)) e = e.getExpression();
    else if (Node.isCallExpression(e)) e = e.getArguments()[0];
    else if (Node.isIdentifier(e)) e = sf.getVariableDeclaration(e.getText())?.getInitializer();
    else return undefined;
  }
  return undefined;
}

function prop(o: ObjectLiteralExpression, name: string): Node | undefined {
  const p = o.getProperty(name);
  return p && Node.isPropertyAssignment(p) ? p.getInitializerOrThrow() : p;
}

function strings(o: ObjectLiteralExpression, name: string, where: string): string[] | undefined {
  const v = prop(o, name);
  if (v === undefined) return undefined;
  const items = Node.isArrayLiteralExpression(v) ? v.getElements() : null;
  if (!items || !items.every((x) => Node.isStringLiteral(x) || Node.isNoSubstitutionTemplateLiteral(x)))
    throw new UserError(`${where}: ${name} must be a list of string literals, because specgap reads it from the file before running anything`);
  return items.map((x) => (x as StringLiteral).getLiteralValue());
}

/**
 * Reads `targets`, `rules` and `env` from the config's text without running it: a `--base` run filters the
 * changed functions before any model call, `rules answer` finds the rules file without starting vitest,
 * and the executor's environment is decided before the config runs in it.
 */
export function staticConfig(path: string): StaticConfig {
  const where = basename(path);
  const sf = parse(readFileSync(path, "utf8"), where);
  try {
    const o = configObject(sf);
    if (!o) return {};
    const out: StaticConfig = {};
    const t = prop(o, "targets");
    if (t !== undefined) {
      if (!Node.isObjectLiteralExpression(t)) throw new UserError(`${where}: targets must be an object literal, because specgap reads it from the file before running anything`);
      const include = strings(t, "include", `${where} targets`);
      const exclude = strings(t, "exclude", `${where} targets`);
      out.targets = { ...(include ? { include } : {}), ...(exclude ? { exclude } : {}) };
    }
    const rules = strings(o, "rules", where);
    if (rules) out.rules = rules;
    const env = strings(o, "env", where);
    if (env) out.env = env;
    return out;
  } finally {
    release(sf);
  }
}
