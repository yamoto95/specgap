import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ROOT, cliIn, prEvent, standInGitHub } from "./helpers.ts";

// On a public repository the pull request comment is public, and so is the workflow artifact to anyone
// signed in to GitHub. A run in CI hides real values from both unless the event says the repository is
// private (or internal), or the user opts in. A local run (no event) writes every value, to local files.
// The visibility comes from the event payload only: no call to GitHub.

const SHOP = join(ROOT, "examples/shop");
/** Real values of the shop: the crash's error text, the request that hit it, and a customer's name. */
const VALUES = ["Cannot read properties", "GET /orders/1047/label", "Hana Wexley"];

let copy = "";
let tmp = "";
beforeAll(() => {
  copy = mkdtempSync(join(ROOT, "examples/.tmp-publish-"));
  cpSync(SHOP, copy, { recursive: true, filter: (src) => !/node_modules|\.specgap/.test(src) });
  tmp = mkdtempSync(join(tmpdir(), "specgap-publish-"));
  const events: Record<string, object> = {
    public: { private: false, visibility: "public" },
    private: { private: true, visibility: "private" },
    internal: { private: true, visibility: "internal" },
    "missing field": {},
  };
  for (const [name, repo] of Object.entries(events)) writeFileSync(join(tmp, `${name}.json`), prEvent(repo));
});
afterAll(() => {
  rmSync(copy, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

/** The environment of a step of an Actions job whose event file is `name`, or of a local run. */
const reach = (name: string): Record<string, string> =>
  name === "local" ? {} : name === "no event file" ? { GITHUB_ACTIONS: "true" } : { GITHUB_ACTIONS: "true", GITHUB_EVENT_PATH: join(tmp, `${name}.json`) };
const CASES = ["local", "private", "internal", "public", "missing field", "missing file", "no event file"] as const;
const SHOWS: Record<(typeof CASES)[number], boolean> = { local: true, private: true, internal: true, public: false, "missing field": false, "missing file": false, "no event file": false };

const comment = (dir: string) => JSON.parse(readFileSync(join(dir, "comment.json"), "utf8")) as { body: string; safety: number };
const files = (dir: string) => (existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name).slice(dir.length + 1)).sort() : []);

async function replayUnder(name: string, out: string) {
  const r = await cliIn(reach(name), "replay", "--root", copy, "--out", join(tmp, out));
  expect(r.code, r.stderr).toBe(0);
  return { ...r, dir: join(tmp, out) };
}

async function withConfig<T>(line: string, f: () => Promise<T>): Promise<T> {
  const path = join(copy, "specgap.config.ts");
  const text = readFileSync(path, "utf8");
  writeFileSync(path, text.replace("  inputs: [", `  ${line}\n  inputs: [`));
  try {
    return await f();
  } finally {
    writeFileSync(path, text);
  }
}

describe("the comment a run writes", () => {
  it.each(CASES)("on %s: hides real values unless the event says the repository is private", async (name) => {
    const r = await replayUnder(name, `replay-${name}`);
    const body = comment(r.dir).body;
    for (const v of VALUES.slice(0, 2)) expect(body.includes(v), v).toBe(SHOWS[name]);
    expect(body.includes("Real input and output values are hidden")).toBe(!SHOWS[name]);
    // The job log of a public repository is public too.
    expect(r.stdout.includes("Cannot read properties")).toBe(SHOWS[name]);
    // Files stay on the machine that ran it, so they keep every value.
    expect(readFileSync(join(r.dir, "REPLAY.md"), "utf8")).toContain("Cannot read properties");
  });

  it("follows redactComment in specgap.config over the visibility", async () => {
    const shown = await withConfig("redactComment: false,", () => replayUnder("public", "replay-optin"));
    expect(comment(shown.dir).body).toContain("Cannot read properties");
    const hidden = await withConfig("redactComment: true,", () => replayUnder("private", "replay-optout"));
    expect(comment(hidden.dir).body).not.toContain("Cannot read properties");
  });
});

describe("the comment step", () => {
  let github: Awaited<ReturnType<typeof standInGitHub>>;
  beforeAll(async () => {
    github = await standInGitHub();
  });
  afterAll(() => github.close());

  /** Posts the comment.json in `from`, in a job whose event is `name`; returns the body GitHub got and the exit code. */
  async function post(name: string, from: string) {
    const before = github.posted.length;
    const r = await cliIn({ ...reach(name), GITHUB_REPOSITORY: "o/r", GITHUB_API_URL: github.api, GITHUB_TOKEN: "t0ken" }, "comment", "--from", join(tmp, from), "--fail-on", "safety");
    expect(github.posted.length, r.stderr).toBe(before + 1);
    return { body: github.posted.at(-1)!, code: r.code, stderr: r.stderr };
  }

  // Without an event file the step cannot tell which pull request to comment on, so it posts nothing at all.
  it.each(["private", "internal", "public", "missing field"] as const)("on %s: posts a comment that shows values only where the repository is private", async (name) => {
    // A comment.json built where values are shown, as a local run writes it.
    if (!existsSync(join(tmp, "replay-local"))) await replayUnder("local", "replay-local");
    const p = await post(name, "replay-local");
    expect(p.body.includes("Cannot read properties")).toBe(SHOWS[name]);
    if (!SHOWS[name]) {
      expect(p.body).toContain("<!-- specgap:pr-comment -->");
      expect(p.body).toContain("did not post its report");
      expect(p.stderr).toContain("withheld");
    }
    // The finding still fails the job when asked, whatever the comment shows.
    expect(p.code).toBe(2);
  });

  it("posts values on a public repository when specgap.config opted in, and a hidden comment as it is", async () => {
    await withConfig("redactComment: false,", () => replayUnder("public", "replay-optin2"));
    expect((await post("public", "replay-optin2")).body).toContain("Cannot read properties");
    await replayUnder("public", "replay-hidden");
    expect((await post("public", "replay-hidden")).body).toBe(comment(join(tmp, "replay-hidden")).body);
  });
});

describe("the artifact", () => {
  const ALL_REPORT = ["report/QUESTIONS.md", "report/comment.json", "report/report.json"];
  const ALL_REPLAY = ["replay/REPLAY.md", "replay/comment.json", "replay/replay.json"];
  let runs: Record<"shown" | "hidden", string>;
  beforeAll(async () => {
    runs = { shown: join(tmp, "run-shown"), hidden: join(tmp, "run-hidden") };
    for (const [k, name] of [["shown", "local"], ["hidden", "public"]] as const) {
      const r = await cliIn(reach(name), "run", "--cached", join(copy, "specgap-alternatives"), "--root", copy, "--out", join(runs[k], "report"));
      expect(r.code, r.stderr).toBe(0);
      await replayUnder(name, `run-${k}/replay`);
    }
  }, 120_000);

  /** Stages `run` (shown or hidden) for upload in a job whose event is `name`; returns the staged files. */
  async function stage(name: string, run: "shown" | "hidden", ...flags: string[]) {
    const to = mkdtempSync(join(tmp, "artifact-"));
    const r = await cliIn(reach(name), "artifact", "--from", join(runs[run], "report"), "--from", join(runs[run], "replay"), "--to", to, ...flags);
    expect(r.code, r.stderr).toBe(0);
    return { to, files: files(to) };
  }

  it.each(["private", "internal"] as const)("on %s: holds the reports with their values, and the bundle only when asked", async (name) => {
    expect((await stage(name, "shown")).files).toEqual([...ALL_REPLAY, ...ALL_REPORT]);
    expect((await stage(name, "shown", "--bundle")).files).toContain("report/bundle.json.gz");
  });

  it.each(["public", "missing field", "missing file", "no event file"] as const)("on %s: holds no real value, and still lets the owner answer", async (name) => {
    const { to, files: staged } = await stage(name, "hidden");
    expect(staged).toEqual(["replay/comment.json", "report/comment.json", "report/report.json"]);
    for (const f of staged) for (const v of VALUES) expect(readFileSync(join(to, f), "utf8"), `${f} ${v}`).not.toContain(v);
    // A comment.json that shows values stays out too.
    expect((await stage(name, "shown")).files).toEqual(["report/report.json"]);
    const rules = join(to, "RULES.yml");
    const r = await cliIn({}, "rules", "answer", "Q1", "c", "--root", copy, "--report", join(to, "report"), "--rules", rules);
    expect(r.code, r.stderr).toBe(0);
    expect(readFileSync(rules, "utf8")).toContain("action: ignore");
  });

  it("holds the values on a public repository when the workflow asks, and none on a private one when it says no", async () => {
    expect((await stage("public", "shown", "--upload-values", "true")).files).toEqual([...ALL_REPLAY, ...ALL_REPORT]);
    expect((await stage("private", "shown", "--upload-values", "false")).files).toEqual(["report/report.json"]);
  });
});
