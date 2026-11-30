import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { type Bundle, parseBundle } from "../src/index.ts";
import type { Audience, Channel, Encoded, Entry } from "../src/index.ts";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const FIXTURES = join(ROOT, "test/fixtures");
export const DEFAULT_RULES = join(ROOT, "rules/default.yml");
/** An opt-in preset that ships in rules/presets/. */
export const preset = (name: string) => join(ROOT, `rules/presets/${name}.yml`);
/** Fixtures derived from a private project. Gitignored: a public checkout does not have them. */
export const PRIVATE_FIXTURES = join(ROOT, "test/fixtures-private");

/** Registers `suite` when `dir` exists; otherwise one skipped test says what is missing. */
export function withPrivate(dir: string, name: string, suite: () => void): void {
  if (existsSync(dir)) suite();
  else describe.skip(name, () => it(`needs ${relative(ROOT, dir)} (private, not in the public repository)`, () => {}));
}

export const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;
export const readYaml = (path: string): unknown => parseYaml(readFileSync(path, "utf8"));
export const cpLen = (s: string) => Array.from(s).length;

/** Plain JS -> the recorder's tagged codec: objects become {$o: entries}, undefined becomes {$u: 1}. */
export function enc(v: unknown): Encoded {
  if (v === undefined) return { $u: 1 };
  if (Array.isArray(v)) return v.map(enc);
  if (v !== null && typeof v === "object") return { $o: Object.entries(v).map(([k, x]) => [k, enc(x)]) };
  return v as Encoded;
}

export interface SourceSpec {
  id: string;
  entry?: Entry;
  audience?: Audience;
  audienceByChannel?: Partial<Record<Channel, Audience>>;
  inputs: { args?: unknown[]; tier?: "real" | "test" | "synthetic"; labels?: string[] }[];
  /** Outcome per input (the `out` envelope, plain JS). */
  orig: unknown[];
  orig2?: unknown[];
  /** alt id -> outcome per input; null leaves the row out. */
  alts: Record<string, (unknown | null)[]>;
  /** The target the alternatives belong to; defaults to the first target. */
  target?: string;
}

/**
 * A bundle with targets `<file>#<name>` (file `src/t.ts` by default) and one source per spec. `cmp` equals `out`.
 * The default entry is a function entry of the first target, the default audience is user.
 */
export function bundle(spec: { targets?: string[]; file?: string; sources: SourceSpec[] }): Bundle {
  const names = spec.targets ?? ["f"];
  const file = spec.file ?? "src/t.ts";
  const tid = (n: string) => `${file}#${n}`;
  const observations: unknown[] = [];
  const blobs: Encoded[] = [];
  const blob = (v: unknown) => blobs.push(enc(v)) - 1;
  const inputs: unknown[] = [];
  for (const s of spec.sources) {
    s.inputs.forEach((inp, i) => {
      const id = `${s.id}#${i}`;
      inputs.push({ id, source: s.id, tier: inp.tier ?? "real", labels: inp.labels ?? [`in${i}`], args: enc(inp.args ?? [i]) });
      const o = blob(s.orig[i]);
      observations.push([s.id, id, "orig", o, o]);
      const o2 = blob((s.orig2 ?? s.orig)[i]);
      observations.push([s.id, id, "orig2", o2, o2]);
      for (const [alt, outs] of Object.entries(s.alts)) {
        if (outs[i] === null) continue;
        const a = blob(outs[i]);
        observations.push([s.id, id, `${tid(s.target ?? names[0]!)}|${alt}`, a, a]);
      }
    });
  }
  return parseBundle({
    format: "specgap/bundle@1",
    targets: names.map((n) => ({ id: tid(n), file, name: n })),
    sources: spec.sources.map((s) => ({
      id: s.id,
      entry: s.entry ?? { kind: "function", target: tid(names[0]!) },
      audience: s.audience ?? "user",
      audienceByChannel: s.audienceByChannel ?? {},
    })),
    inputs,
    blobs,
    observations,
  });
}

/** A function source whose original returns `orig[i]` and whose alternatives return `alts[a][i]`. */
export const returns = (id: string, orig: unknown[], alts: Record<string, unknown[]>, extra: Partial<SourceSpec> = {}): SourceSpec => ({
  id,
  inputs: orig.map(() => ({})),
  orig: orig.map((ok) => ({ ok })),
  alts: Object.fromEntries(Object.entries(alts).map(([a, xs]) => [a, xs.map((ok) => ({ ok }))])),
  ...extra,
});

/** A rules document with the given entries and nothing else. */
export const rulesDoc = (rules: object[], policies: object[] = []) => ({ rules, policies });

export const rule = (id: string, kind: "safety" | "owner" | "preset", matcher: object, action: string, scope: object = {}) => ({
  id,
  statement: id,
  scope,
  kind,
  matcher,
  action,
  origin: "test",
  status: "active",
});

/** The CLI from src/, with `env` as its whole environment (no GitHub variables of the job that runs the tests). */
export function cliIn(env: Record<string, string>, ...args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(ROOT, "src/cli.ts"), ...args], { env: { PATH: process.env.PATH!, HOME: process.env.HOME ?? ROOT, ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/**
 * A stand-in for GitHub's issue comments API on 127.0.0.1, for pull request 7 of o/r: it starts with no
 * comment and keeps every body specgap creates or edits. Nothing leaves the machine.
 */
export async function standInGitHub(): Promise<{ api: string; posted: string[]; close: () => void }> {
  const posted: string[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d: Buffer) => (raw += d));
    req.on("end", () => {
      res.writeHead(req.method === "POST" ? 201 : 200, { "content-type": "application/json" });
      if (req.method !== "GET") posted.push((JSON.parse(raw) as { body: string }).body);
      res.end(JSON.stringify(req.method === "GET" ? [] : { id: posted.length, html_url: `http://127.0.0.1/o/r/pull/7#${posted.length}` }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { api: `http://127.0.0.1:${(server.address() as { port: number }).port}`, posted, close: () => server.close() };
}

/** A pull request event for o/r#7 whose `repository` is `repo`, as GitHub Actions writes it to GITHUB_EVENT_PATH. */
export const prEvent = (repo: object) => JSON.stringify({ action: "opened", number: 7, pull_request: { number: 7 }, repository: { full_name: "o/r", ...repo } });
