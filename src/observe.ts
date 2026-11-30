import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import type { Handler, InputRow, RequestSpec, SourceConfig } from "./config.ts";
import { encode, revive } from "./encode.ts";
import { UserError } from "./errors.ts";
import { EXPOSE, SEEN, SELECT } from "./splice.ts";
import type { AltId, Encoded, Entry, Input, InputId, InputSource, Observation, SourceId, Target, TargetId, Tier, Variant } from "./types.ts";

// The recorder: every real input through the original and every surviving alternative, in this
// process. Order per source: the original (run 1), each alternative of each target the source
// reached, then the original again (run 2). Run 2 comes last, so a non-zero self-diff means either
// nondeterminism or state an alternative left behind: both make the harness unsound.

export type Call = (args: unknown[]) => unknown;

/** A source ready to record: its entry resolved to a callable, its inputs loaded. */
export interface LoadedSource {
  source: InputSource;
  config: SourceConfig;
  call: Call;
  inputs: Input[];
}

export interface Recording {
  observations: Observation[];
  /** Source -> the targets its inputs reached on the original. */
  reach: Map<SourceId, Set<TargetId>>;
}

const PROTOS = [Object.prototype, Array.prototype, String.prototype, Function.prototype, Map.prototype, Set.prototype, RegExp.prototype, Number.prototype];
type ProtoSnapshot = Map<PropertyKey, PropertyDescriptor>[];
const snapshotProtos = (): ProtoSnapshot => PROTOS.map((p) => new Map(Reflect.ownKeys(p).map((k) => [k, Object.getOwnPropertyDescriptor(p, k)!])));

/** Puts every built-in prototype back as it was and names what had changed. */
function restoreProtos(before: ProtoSnapshot): string[] {
  const changed: string[] = [];
  PROTOS.forEach((p, i) => {
    const was = before[i]!;
    for (const k of Reflect.ownKeys(p)) {
      if (!was.has(k)) {
        changed.push(String(k));
        delete (p as Record<PropertyKey, unknown>)[k];
      }
    }
    for (const [k, d] of was) {
      const now = Object.getOwnPropertyDescriptor(p, k);
      if (!now || now.value !== d.value || now.get !== d.get || now.set !== d.set) {
        changed.push(String(k));
        Object.defineProperty(p, k, d);
      }
    }
  });
  return changed;
}

const TIMEOUT = Symbol("timeout");
const isThenable = (v: unknown): v is PromiseLike<unknown> => !!v && (typeof v === "object" || typeof v === "function") && typeof (v as { then?: unknown }).then === "function";

function withTimeout(p: PromiseLike<unknown>, ms: number): Promise<unknown> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([Promise.resolve(p), new Promise((_, reject) => (timer = setTimeout(() => reject(TIMEOUT), ms)))]).finally(() => clearTimeout(timer));
}

/** Sets the compared form of one path to undefined. `*` matches any key or index. */
function maskPath(e: Encoded, parts: readonly string[]): Encoded {
  if (!parts.length) return { $u: 1 };
  const [head, ...rest] = parts as [string, ...string[]];
  if (Array.isArray(e)) return e.map((x, i) => (head === "*" || head === String(i) ? maskPath(x, rest) : x));
  if (e && typeof e === "object" && Array.isArray(e.$o)) {
    const entries = (e.$o as [string, Encoded][]).map(([k, x]): [string, Encoded] => [k, head === "*" || head === k ? maskPath(x, rest) : x]);
    return { ...e, $o: entries };
  }
  return e;
}

function safeEncode(v: unknown): Encoded {
  try {
    return encode(v);
  } catch (e) {
    return { unencodable: String((e as Error)?.message ?? e) };
  }
}

/** One call of one variant on one input: the outcome envelope, encoded. */
/** Thrown in place of ending the process: the call is recorded as a crash, and the run goes on. */
class Exit {
  readonly how: string;
  constructor(how: string) {
    this.how = how;
  }
}

/**
 * Makes process.exit and process.abort throw while `f` runs, awaited part included. A call that would end
 * the process is a crash the safety floor reports, not the end of the run. One that comes later, from a
 * timer, still ends the executor, and the parent says so.
 */
async function withoutExit<T>(f: () => Promise<T>): Promise<T> {
  const { exit, abort } = process;
  process.exit = ((code?: number | string | null) => {
    throw new Exit(`process.exit(${code ?? ""})`);
  }) as typeof process.exit;
  process.abort = (() => {
    throw new Exit("process.abort()");
  }) as typeof process.abort;
  try {
    return await f();
  } finally {
    process.exit = exit;
    process.abort = abort;
  }
}

export async function observeCall(src: LoadedSource, input: Input, timeoutMs: number): Promise<{ out: Encoded; cmp: Encoded }> {
  const decoded = revive(input.args) as unknown[];
  const args = src.config.prepare ? src.config.prepare(decoded) : decoded;
  const before = snapshotProtos();
  let o: Record<string, unknown>;
  try {
    o = { ok: await withoutExit(async () => {
      const ret = src.call(args);
      return isThenable(ret) ? await withTimeout(ret, timeoutMs) : ret;
    }) };
  } catch (e) {
    o =
      e instanceof Exit
        ? { crash: true, exit: e.how }
        : e === TIMEOUT
          ? { timeout: true }
          : { throws: (e as { constructor?: { name?: string } } | null)?.constructor?.name ?? typeof e, msg: String((e as Error)?.message ?? e).slice(0, 300) };
  }
  const polluted = restoreProtos(before);
  if (src.source.entry.kind === "function") o.argsAfter = args;
  if (polluted.length) o.polluted = polluted;
  const out = safeEncode(o);
  // Error text is shown but not compared: the class is the behavior, the wording is a preset's business.
  const { msg: _msg, ...compared } = o;
  let cmp = o.throws ? safeEncode(compared) : out;
  for (const m of src.config.mask ?? []) cmp = maskPath(cmp, m.split("."));
  return { out, cmp };
}

type Global = { [SELECT]?: Record<string, number>; [SEEN]?: Set<string> };
const g = globalThis as Global;

/**
 * Runs one variant on every input of a source. Returns the targets the dispatchers saw. The globals
 * are put back as they were, because a run can sit inside a test that another run is splicing.
 */
async function runSource(src: LoadedSource, variant: Variant, select: Record<string, number>, timeoutMs: number, out: Observation[]): Promise<Set<TargetId>> {
  const before = { select: g[SELECT], seen: g[SEEN] };
  g[SELECT] = select;
  const seen = new Set<string>();
  g[SEEN] = seen;
  try {
    for (const input of src.inputs) {
      const { out: o, cmp } = await observeCall(src, input, timeoutMs);
      out.push({ source: src.source.id, input: input.id, variant, out: o, cmp });
    }
  } finally {
    g[SELECT] = before.select ?? {};
    if (before.seen) g[SEEN] = before.seen;
    else delete g[SEEN];
  }
  return seen as Set<TargetId>;
}

/** Records every source on the original and on the given surviving alternatives (target -> alternative numbers). */
export async function record(sources: readonly LoadedSource[], survivors: ReadonlyMap<TargetId, readonly number[]>, timeoutMs: number): Promise<Recording> {
  const observations: Observation[] = [];
  const reach = new Map<SourceId, Set<TargetId>>();
  for (const s of sources) reach.set(s.source.id, await runSource(s, { kind: "original", run: 1 }, {}, timeoutMs, observations));
  for (const [target, alts] of survivors) {
    for (const s of sources) {
      if (!reach.get(s.source.id)!.has(target)) continue;
      for (const k of alts) await runSource(s, { kind: "alternative", target, alt: `alt${k}` as AltId }, { [target]: k }, timeoutMs, observations);
    }
  }
  for (const s of sources) await runSource(s, { kind: "original", run: 2 }, {}, timeoutMs, observations);
  return { observations, reach };
}

// ---- loading sources ----

const rowSchema = z.strictObject({
  args: z.array(z.unknown()),
  labels: z.array(z.string()).optional(),
  tier: z.enum(["real", "test", "synthetic"]).optional(),
});

interface Row {
  args: Encoded;
  labels?: string[] | undefined;
  tier?: Tier | undefined;
}

function* jsonlRows(path: string, encoding: "json" | "specgap"): Generator<Row> {
  const lines = readFileSync(path, "utf8").split("\n");
  for (const [n, line] of lines.entries()) {
    if (!line.trim()) continue;
    let row;
    try {
      row = rowSchema.parse(JSON.parse(line));
    } catch (e) {
      throw new Error(`${path}:${n + 1}: ${(e as Error).message}`);
    }
    yield { ...row, args: encoding === "specgap" ? (row.args as Encoded) : encode(row.args) };
  }
}

async function loadRows(load: SourceConfig["load"], root: string): Promise<Row[]> {
  if (typeof load !== "function") return [...jsonlRows(isAbsolute(load.jsonl) ? load.jsonl : join(root, load.jsonl), load.encoding ?? "json")];
  const rows: Row[] = [];
  const it = (await load()) as Iterable<InputRow> | AsyncIterable<InputRow>;
  for await (const r of it) {
    const row = rowSchema.parse(r);
    rows.push({ ...row, args: encode(row.args) });
  }
  return rows;
}

const ROUTE = /^([A-Z]+) (\/\S*)$/;

function httpCall(route: string, handler: Handler): Call {
  const [, method, path] = ROUTE.exec(route)!;
  return async (args) => {
    const spec = (args[0] ?? {}) as RequestSpec;
    const headers = new Headers(spec.headers);
    let body: string | undefined;
    if (spec.body !== undefined) {
      body = typeof spec.body === "string" ? spec.body : JSON.stringify(spec.body);
      if (typeof spec.body !== "string" && !headers.has("content-type")) headers.set("content-type", "application/json");
    }
    const res = await handler(new Request(new URL(spec.path ?? path!, "http://specgap.test"), { method: spec.method ?? method!, headers, ...(body === undefined ? {} : { body }) }));
    const text = await res.text();
    const type = res.headers.get("content-type");
    let parsed: unknown = text;
    if (type === null || type.includes("json")) {
      try {
        parsed = JSON.parse(text);
      } catch {
        // not JSON: keep the text
      }
    }
    return { status: res.status, body: parsed };
  };
}

function defaultLabel(c: SourceConfig, args: Encoded): string[] {
  if (c.entry.kind !== "http") return [];
  const spec = (revive(args) as unknown[])[0] as RequestSpec | undefined;
  const [, method, path] = ROUTE.exec(c.entry.route)!;
  return [`${spec?.method ?? method} ${spec?.path ?? path}`];
}

export const entryTarget = (e: { file: string; export: string }) => `${e.file}#${e.export}` as TargetId;

/** The source's reference oracle as a callable of the same shape as its entry, or null when it declares none. */
export async function oracleCall(c: SourceConfig): Promise<Call | null> {
  if (!c.oracle) return null;
  const impl = await c.oracle();
  if (typeof impl !== "function") throw new UserError(`source ${c.id}: oracle() must return a function`);
  if (c.entry.kind === "http") return httpCall(c.entry.route, impl as Handler);
  return (args) => (impl as (...a: unknown[]) => unknown)(...args);
}

/** Resolves an entry's callable through `importModule` (the run's Vite pipeline) and loads its inputs. */
export async function loadSource(c: SourceConfig, root: string, importModule: (abs: string) => Promise<Record<string, unknown>>): Promise<LoadedSource> {
  const id = c.id as SourceId;
  let call: Call;
  let entry: Entry;
  if (c.entry.kind === "function") {
    const mod = await importModule(join(root, c.entry.file));
    const [head, method] = c.entry.export.split(".") as [string, string | undefined];
    const owner = mod[head] ?? mod[`${EXPOSE}${head}`];
    const fn = method ? (owner as Record<string, unknown> | undefined)?.[method] : owner;
    if (typeof fn !== "function") throw new Error(`source ${c.id}: ${c.entry.file} has no function ${c.entry.export}`);
    call = method ? (args) => (fn as (...a: unknown[]) => unknown).apply(owner, args) : (args) => (fn as (...a: unknown[]) => unknown)(...args);
    entry = { kind: "function", target: entryTarget(c.entry) };
  } else {
    call = httpCall(c.entry.route, await c.entry.handler());
    entry = { kind: "http", route: c.entry.route, captures: [] };
  }
  const rows = await loadRows(c.load, root);
  const inputs: Input[] = rows.map((r, n) => ({
    id: `${id}#${n}` as InputId,
    source: id,
    tier: r.tier ?? "real",
    labels: r.labels ?? defaultLabel(c, r.args),
    args: r.args,
  }));
  return { source: { id, entry, audience: c.audience, audienceByChannel: c.audienceByChannel ?? {} }, config: c, call, inputs };
}

/** Targets a bundle needs: the changed ones, plus every function entry (the core checks entries name a target). */
export function bundleTargets(changed: readonly Target[], sources: readonly LoadedSource[]): Target[] {
  const out = new Map<string, Target>(changed.map((t) => [t.id, { id: t.id, file: t.file, name: t.name }]));
  for (const s of sources) {
    const e = s.config.entry;
    if (e.kind === "function" && !out.has(entryTarget(e))) out.set(entryTarget(e), { id: entryTarget(e), file: e.file, name: e.export });
  }
  return [...out.values()];
}
