import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { SEEN, SELECT } from "./splice.ts";
import { matchesAny } from "./targets.ts";
import type { TargetId } from "./types.ts";

// One vitest instance for the whole run, created with the project's own vitest (createVitest).
// A Vite plugin serves the switch modules in place of the target files, so nothing in the
// project's sources is written. Each (alternative, test file) pair is a small wrapper test file
// that selects the alternative and imports the real test file; one runTestSpecifications call
// runs all of them. The same instance imports modules for the recorder (vitest.import).
//
// Copies of one test file must not share a directory: they would share its fixed paths and files.
// Lane 0 is the project; every other lane is a copy of it under the run directory, with
// node_modules linked and the switch modules served at its paths too. Copies of a file run at the
// same time only in different lanes.

interface TestCaseLike {
  result(): { state: string };
}
interface TestModuleLike {
  moduleId: string;
  state(): string;
  children: { allTests(): Iterable<TestCaseLike> };
}
interface SpecLike {
  moduleId: string;
}
interface ProjectLike {
  createSpecification(moduleId: string): SpecLike;
}
interface VitestLike {
  globTestSpecifications(): Promise<SpecLike[]>;
  runTestSpecifications(specs: SpecLike[]): Promise<{ testModules: TestModuleLike[]; unhandledErrors: unknown[] }>;
  getRootProject(): ProjectLike;
  import<T>(moduleId: string): Promise<T>;
  close(): Promise<void>;
}

/** The project's vitest, not ours: test files import vitest from the project, and both must be the same copy. */
async function projectVitest(root: string): Promise<{ createVitest: (...a: unknown[]) => Promise<VitestLike> }> {
  let path: string;
  try {
    path = createRequire(join(root, "package.json")).resolve("vitest/node");
  } catch {
    throw new Error(`vitest is not installed for ${root}: specgap runs your tests with your vitest`);
  }
  return import(pathToFileURL(path).href) as Promise<{ createVitest: (...a: unknown[]) => Promise<VitestLike> }>;
}

/** Serves switch modules (absolute path -> text) in place of the files on disk. */
export function splicePlugin(files: ReadonlyMap<string, string>) {
  return {
    name: "specgap:switch-modules",
    enforce: "pre" as const,
    load(id: string) {
      return files.get(id.split("?")[0]!);
    },
  };
}

/** `skip`: nothing failed and nothing passed, so the file cannot judge anything. */
export interface ModuleOutcome {
  outcome: "pass" | "fail" | "skip";
  tests: number;
}

export interface Baseline {
  /** Test files that pass on the original, relative to root. */
  passing: string[];
  /** Test files that fail on the original. They cannot judge alternatives and are left out. */
  failing: string[];
  /** Test files where every test skipped (or that have none). They are left out too. */
  skipped: string[];
  /** Target id -> the passing test files that called it. */
  callers: Map<TargetId, string[]>;
}

export interface AlternativeJob {
  target: TargetId;
  alt: number;
  tests: readonly string[];
}

const OWNER = "owner.pid";
/** A run directory with no owner file is a crashed run's only when it is older than this. */
const ORPHAN_AGE_MS = 10 * 60_000;

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * Removes `.specgap/run-*` directories that a run left behind when it crashed: their owner process
 * is gone. A directory of a live run, including another run on the same checkout, is kept.
 */
export function sweepRunDirs(stateDir: string): string[] {
  if (!existsSync(stateDir)) return [];
  const removed: string[] = [];
  for (const e of readdirSync(stateDir, { withFileTypes: true })) {
    if (!e.isDirectory() || !e.name.startsWith("run-")) continue;
    const dir = join(stateDir, e.name);
    const owner = join(dir, OWNER);
    const pid = existsSync(owner) ? Number(readFileSync(owner, "utf8")) : NaN;
    const stale = Number.isInteger(pid) ? !alive(pid) : Date.now() - statSync(dir).mtimeMs > ORPHAN_AGE_MS;
    if (!stale) continue;
    rmSync(dir, { recursive: true, force: true });
    removed.push(dir);
  }
  return removed;
}

/** At most this many lanes, the project included: one per core is what the test workers can use. */
const MAX_LANES = Math.max(1, availableParallelism());

/**
 * Copies `from` into `to`. A node_modules directory is linked, not copied; `skip` (the run state) and
 * .git are left out; a link is copied as a link.
 */
function copyTree(from: string, to: string, skip: string): void {
  mkdirSync(to, { recursive: true });
  for (const e of readdirSync(from, { withFileTypes: true })) {
    const src = join(from, e.name);
    const dst = join(to, e.name);
    if (src === skip || e.name === ".git") continue;
    if (e.isSymbolicLink()) symlinkSync(readlinkSync(src), dst);
    else if (e.isDirectory()) e.name === "node_modules" ? symlinkSync(src, dst, "dir") : copyTree(src, dst, skip);
    else if (e.isFile()) copyFileSync(src, dst);
  }
}

export class TestRunner {
  private n = 0;
  private readonly vitest: VitestLike;
  readonly root: string;
  private readonly dir: string;
  /** What the plugin serves. Each lane adds its own paths. */
  private readonly served: Map<string, string>;
  private readonly switchModules: ReadonlyMap<string, string>;
  /** Lane roots; lane 0 is the project itself. */
  private readonly lanes: string[];
  private constructor(vitest: VitestLike, root: string, dir: string, served: Map<string, string>) {
    this.vitest = vitest;
    this.root = root;
    this.dir = dir;
    this.served = served;
    this.switchModules = new Map(served);
    this.lanes = [root];
  }

  static async create(root: string, switchModules: ReadonlyMap<string, string>): Promise<TestRunner> {
    const { createVitest } = await projectVitest(root);
    // A directory of its own, so two runs on one checkout (a CI matrix, parallel tests) do not clobber each other.
    mkdirSync(join(root, ".specgap"), { recursive: true });
    sweepRunDirs(join(root, ".specgap"));
    const dir = mkdtempSync(join(root, ".specgap/run-"));
    writeFileSync(join(dir, OWNER), String(process.pid));
    mkdirSync(join(dir, "hits"));
    // fsModuleCache (on by default in vitest 5.1) keys a module by its file on disk, not by what a plugin
    // served for it, so a later run would get an earlier run's switch modules and test old alternatives.
    const served = new Map(switchModules);
    const vitest = await createVitest(
      { root, watch: false, reporters: [], silent: true, passWithNoTests: true, fsModuleCache: false },
      { plugins: [splicePlugin(served)], logLevel: "silent", clearScreen: false },
    );
    return new TestRunner(vitest, root, dir, served);
  }

  /** Lane `k`'s root, copied on first use. The run directory lives under the state dir, which no lane copies. */
  private lane(k: number): string {
    while (this.lanes.length <= k) {
      const lane = join(this.dir, `lane${this.lanes.length}`);
      copyTree(this.root, lane, dirname(this.dir));
      for (const [abs, text] of this.switchModules) this.served.set(join(lane, relative(this.root, abs)), text);
      this.lanes.push(lane);
    }
    return this.lanes[k]!;
  }

  /** `test` (relative to the root) as lane `k` holds it. A file written after the lane was copied, such as a pin check, is copied now. */
  private inLane(test: string, k: number): string {
    const lane = this.lane(k);
    const path = join(lane, test);
    if (k > 0 && !existsSync(path)) {
      mkdirSync(dirname(path), { recursive: true });
      copyFileSync(join(this.root, test), path);
    }
    return path;
  }

  /** The project's test files, relative to root, filtered by `include` globs when given. */
  async testFiles(include?: readonly string[]): Promise<string[]> {
    const files = [...new Set((await this.vitest.globTestSpecifications()).map((s) => relative(this.root, s.moduleId)))].sort();
    return include ? files.filter((f) => matchesAny(f, include)) : files;
  }

  /** `test` is a path relative to the root, or an absolute path in a lane. */
  private wrapper(test: string, select: Record<string, number>, hits?: string): string {
    const path = join(this.dir, `w${this.n++}.test.mjs`);
    let spec = relative(dirname(path), resolve(this.root, test));
    if (!spec.startsWith(".")) spec = `./${spec}`;
    // The set is kept by reference: a test may replace or delete the global (specgap's own tests do).
    const lines = [
      `globalThis.${SELECT} = ${JSON.stringify(select)};`,
      `const seen = (globalThis.${SEEN} = new Set());`,
      ...(hits
        ? [
            `import { afterAll } from "vitest";`,
            `import { writeFileSync } from "node:fs";`,
            `afterAll(() => writeFileSync(${JSON.stringify(hits)}, JSON.stringify([...seen])));`,
          ]
        : []),
      `await import(${JSON.stringify(spec)});`,
    ];
    writeFileSync(path, lines.join("\n") + "\n");
    return path;
  }

  private async runWrappers(paths: readonly string[]): Promise<Map<string, ModuleOutcome>> {
    if (!paths.length) return new Map();
    const project = this.vitest.getRootProject();
    const result = await this.vitest.runTestSpecifications(paths.map((p) => project.createSpecification(p)));
    const failedByError = new Set(
      result.unhandledErrors.map((e) => (e as { VITEST_TEST_PATH?: string } | null)?.VITEST_TEST_PATH).filter((p): p is string => typeof p === "string"),
    );
    const out = new Map<string, ModuleOutcome>();
    for (const m of result.testModules) {
      const states = [...m.children.allTests()].map((t) => t.result().state);
      const failed = m.state() === "failed" || failedByError.has(m.moduleId) || states.includes("failed");
      out.set(m.moduleId, { outcome: failed ? "fail" : states.includes("passed") ? "pass" : "skip", tests: states.length });
    }
    return out;
  }

  /** Runs every test file on the original and records which targets each one calls. */
  async baseline(tests: readonly string[]): Promise<Baseline> {
    const jobs = tests.map((test, i) => {
      const hits = join(this.dir, "hits", `${i}.json`);
      return { test, hits, path: this.wrapper(test, {}, hits) };
    });
    const res = await this.runWrappers(jobs.map((j) => j.path));
    const passing: string[] = [];
    const failing: string[] = [];
    const skipped: string[] = [];
    const callers = new Map<TargetId, string[]>();
    for (const j of jobs) {
      const outcome = res.get(j.path)?.outcome ?? "fail";
      if (outcome !== "pass") {
        (outcome === "skip" ? skipped : failing).push(j.test);
        continue;
      }
      passing.push(j.test);
      const ids = existsSync(j.hits) ? (JSON.parse(readFileSync(j.hits, "utf8")) as TargetId[]) : [];
      for (const id of ids) callers.set(id, [...(callers.get(id) ?? []), j.test]);
    }
    return { passing, failing, skipped, callers };
  }

  /**
   * Runs each alternative against the test files that called its target. Passing means every one passed.
   * Copies of one test file run at the same time only in different lanes: in one directory they would
   * share its fixed paths and files, and fail for that alone. The k-th copy of a file runs in lane
   * k mod L, in round k div L. A fixed port or a path outside the project is still shared.
   */
  async alternatives(jobs: readonly AlternativeJob[]): Promise<Map<string, boolean>> {
    const pairs = jobs.flatMap((j) => j.tests.map((test) => ({ key: `${j.target}|${j.alt}`, test, select: { [j.target]: j.alt } })));
    const perFile = new Map<string, number>();
    for (const p of pairs) perFile.set(p.test, (perFile.get(p.test) ?? 0) + 1);
    const width = Math.max(1, Math.min(Math.max(0, ...perFile.values()), MAX_LANES));
    const rounds: string[][] = [];
    const copies = new Map<string, number>();
    const runs = pairs.map((p) => {
      const k = copies.get(p.test) ?? 0;
      copies.set(p.test, k + 1);
      const path = this.wrapper(k % width ? this.inLane(p.test, k % width) : p.test, p.select);
      (rounds[Math.floor(k / width)] ??= []).push(path);
      return { key: p.key, path };
    });
    const res = new Map<string, ModuleOutcome>();
    for (const round of rounds) for (const [path, outcome] of await this.runWrappers(round)) res.set(path, outcome);
    const out = new Map<string, boolean>(jobs.map((j) => [`${j.target}|${j.alt}`, true]));
    for (const r of runs) if (res.get(r.path)?.outcome !== "pass") out.set(r.key, false);
    return out;
  }

  /**
   * Runs one test file, given as text, on the original and on each listed alternative of `target`.
   * The file lives in the run directory, so root-absolute imports ("/src/x.ts") reach the project.
   */
  async check(text: string, target: TargetId, alts: readonly number[]): Promise<{ original: boolean; alternatives: Map<number, boolean> }> {
    const rel = relative(this.root, join(this.dir, `check${this.n++}.test.ts`));
    writeFileSync(join(this.root, rel), text);
    // Alternative 0 has no case in the dispatcher, so it runs the original.
    const res = await this.alternatives([0, ...alts].map((alt) => ({ target, alt, tests: [rel] })));
    return { original: res.get(`${target}|0`) ?? false, alternatives: new Map(alts.map((k) => [k, res.get(`${target}|${k}`) ?? false])) };
  }

  /** Imports a module through the same Vite pipeline, so the switch modules and the project's transforms apply. */
  import<T>(absPath: string): Promise<T> {
    return this.vitest.import<T>(absPath);
  }

  async close(): Promise<void> {
    await this.vitest.close();
    rmSync(this.dir, { recursive: true, force: true });
    // .specgap/ also holds reports by default: remove it only when the run left it empty.
    const parent = dirname(this.dir);
    if (existsSync(parent) && readdirSync(parent).length === 0) rmdirSync(parent);
  }
}
