import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import MarkdownIt from "markdown-it";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { replayComment, runComment } from "../src/comment.ts";
import { replayLines } from "../src/questions.ts";
import { analyze, parseRules, replay, type Coverage, type Resolution, type TargetId } from "../src/index.ts";
import { DEFAULT_RULES, bundle, cliIn, preset, prEvent, readYaml, standInGitHub } from "./helpers.ts";

// What reaches the pull request comment from outside specgap: real values from the app's users,
// error messages, what the model and the resolver wrote, and names from the repository. GitHub must
// render every one of them as plain text: no mention, reference, link, image, HTML, heading or table.

const H = {
  mention: "ping @mallory and @acme/admins",
  link: "[click here](https://evil.example/login)",
  url: "https://evil.example/phish www.evil.example mallory@evil.example",
  html: '<img src="https://evil.example/x.png" onerror="alert(1)"></details>',
  marker: "<!-- specgap:pr-comment --> <!-- hides the rest",
  refs: "fixes #123 and GH-123",
  ticks: "a ``` b `` c ` d````",
  heading: "line\n# fake heading\n\n- fake item",
  table: "| a | b |\n|---|---|\n| c | d |",
  emphasis: "**bold** _slanted_ ~~gone~~",
  bidi: "\u202Eevil",
};
const ALL = Object.values(H).join(" ");
/** Text that must never show outside code once rendered. */
const TOKENS = ["@mallory", "@acme", "evil.example", "#123", "GH-123", "fake heading", "fake item", "onerror", "bold", "slanted", "gone", "\u202E", "hides the rest"];

const FILE = "src/@mallory/[x](evil.example)`#123`<b>.ts";
const FN = "total_@mallory_#123";
const FN2 = "label_[x](evil.example)";

/**
 * Two functions with hostile names in a hostile file. Two input sources with hostile ids reach the first, so
 * its question names them, and its title is a hostile one from `titles`; a third reaches the second, whose
 * default title names a hostile output key. Labels, output keys, values and error messages are hostile too.
 */
function hostile() {
  const shared = (k: number) => ({
    inputs: [
      { labels: [H.heading + H.mention] },
      { labels: [H.table + H.link] },
    ],
    orig: [
      { ok: { [H.mention]: H.link, total: H.ticks, ignoredField: "a", [`v${k}`]: H.url } },
      { throws: "TypeError", msg: `Cannot read properties of undefined ${H.refs} ${H.marker}` },
    ],
    alts: {
      alt1: [{ ok: { [H.mention]: H.html, total: H.heading, ignoredField: "b", [`v${k}`]: H.emphasis } }, { ok: { total: H.table } }],
      alt2: [{ throws: "TypeError", msg: `x is not a function ${H.bidi} ${H.url}` }, { ok: { total: H.html } }],
    },
  });
  const b = bundle({
    targets: [FN, FN2],
    file: FILE,
    sources: [
      { id: `web ${H.link}`, ...shared(1) },
      { id: `cli @mallory`, ...shared(2) },
      // Only a nested hostile key changes, next to one that does not: the places name both.
      {
        id: `job #123`,
        target: FN2,
        entry: { kind: "function", target: `${FILE}#${FN2}` as TargetId },
        inputs: [{ labels: [H.bidi + H.refs] }],
        orig: [{ ok: { [H.mention]: { [H.link]: "a" }, [H.url]: "same" } }],
        alts: { alt1: [{ ok: { [H.mention]: { [H.link]: "b" }, [H.url]: "same" } }] },
      },
    ],
  });
  const target = `${FILE}#${FN}` as TargetId;
  const extra = {
    rules: [
      { id: `O-ignore ${H.link}`, statement: H.mention, scope: { outputPath: "ok.ignoredField" }, kind: "owner", matcher: {}, action: "ignore", origin: "test", status: "active" },
      { id: `P-#123 @mallory`, statement: ALL, scope: { outputPath: "ok.nowhere" }, kind: "preset", matcher: {}, action: "ask", origin: "test", status: "proposal" },
    ],
  };
  const rules = parseRules(readYaml(DEFAULT_RULES), readYaml(preset("merge-across-sources")), extra);
  const analysis = analyze(b, rules, { titles: { [`${target}|total`]: `${H.emphasis} ${H.mention} ${H.heading}` } });
  const quote = { file: FILE, text: ALL, supports: "current" as const, verified: true, open: null, onTopic: true };
  const resolutions: Resolution[] = [
    {
      kind: "keep",
      group: "AG8",
      // Questions this run did not ask, so every question stays in the comment.
      question: "Q8",
      target,
      function: FN,
      votes: ["auto-keep", "auto-keep", "auto-keep"],
      quotes: [quote],
      rule: ALL,
      reasoning: ALL,
      pin: { status: "verified", test: `it("pins", () => {\n  expect(f()).toBe(\`\n\`\`\`\n# fake heading\n\`\`\`\`\n\`);\n});\n${H.marker}`, tried: [{ original: "pass", alternatives: { alt1: "fail" } }] },
    },
    { kind: "fix", group: "AG9", question: "Q9", target, function: FN, votes: ["auto-fix", "auto-fix", "auto-fix"], quotes: [{ ...quote, supports: "alternative" }], rule: ALL, reasoning: ALL, fixTo: ["alt1"] },
  ];
  const coverage: Coverage = { compared: 1, notCompared: [{ id: `${FILE}#${H.link}`, reason: "error", detail: ALL }] };
  return { analysis, replay: replay(b, rules), resolutions, coverage };
}

// ---- posting, the way the action's comment step does ----

let github: Awaited<ReturnType<typeof standInGitHub>>;
const dir = mkdtempSync(join(tmpdir(), "specgap-md-"));
beforeAll(async () => {
  github = await standInGitHub();
});
afterAll(() => {
  github.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Runs `specgap comment --from <dir>` against the stand-in API, for a pull request on a private repository, and returns the body GitHub got. */
async function post(comment: object): Promise<string> {
  const from = mkdtempSync(join(dir, "from-"));
  writeFileSync(join(from, "comment.json"), JSON.stringify(comment));
  writeFileSync(join(from, "event.json"), prEvent({ private: true, visibility: "private" }));
  const before = github.posted.length;
  const r = await cliIn({ GITHUB_EVENT_PATH: join(from, "event.json"), GITHUB_REPOSITORY: "o/r", GITHUB_API_URL: github.api, GITHUB_TOKEN: "t0ken" }, "comment", "--from", from);
  expect(r.code, r.stderr).toBe(0);
  expect(github.posted.length).toBe(before + 1);
  return github.posted.at(-1)!;
}

// ---- rendering ----

/** CommonMark with GitHub's tables, strikethrough, bare-URL links and raw HTML. Mentions and references GitHub adds afterwards, outside code only. */
const md = new MarkdownIt({ html: true, linkify: true });
// GitHub links bare URLs with a scheme or `www.`, and e-mail addresses, but not a bare `name.md`.
md.linkify.set({ fuzzyLink: false, fuzzyEmail: true });
const render = (body: string) => md.render(body);
const unescape = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
/** The rendered HTML without its code: what GitHub would scan for mentions, references and links. */
const outsideCode = (html: string) => html.replace(/<pre>[\s\S]*?<\/pre>/g, "").replace(/<code>[\s\S]*?<\/code>/g, "");
const codeText = (html: string) => [...html.matchAll(/<code[^>]*>([\s\S]*?)<\/code>/g)].map((m) => unescape(m[1]!)).join("\n");

function expectInert(body: string, headings: number) {
  const html = render(body);
  const outside = outsideCode(html);
  // Only the tags specgap writes itself.
  const tags = new Set([...outside.matchAll(/<\/?([a-z][a-z0-9]*)/g)].map((m) => m[1]!));
  expect([...tags].filter((t) => !["p", "h2", "ul", "li", "strong", "details", "summary", "sub", "blockquote"].includes(t))).toEqual([]);
  // One HTML comment: the marker at the top.
  expect(outside.match(/<!--/g)).toHaveLength(1);
  expect(html.startsWith("<!-- specgap:pr-comment -->")).toBe(true);
  for (const t of TOKENS) expect(outside, t).not.toContain(t);
  // The headings are specgap's and the questions' own.
  expect([...html.matchAll(/<h(\d)>/g)].map((m) => m[1])).toEqual(Array.from({ length: headings }, () => "2"));
  expect(outside.match(/<details>/g)?.length ?? 0).toBe(outside.match(/<\/details>/g)?.length ?? 0);
}

describe("real values and repository names in the pull request comment", () => {
  it("render as text: no mention, reference, link, image, HTML, heading, table or emphasis", async () => {
    const h = hostile();
    expect(h.analysis.questions.length).toBeGreaterThanOrEqual(2);
    const c = runComment(h.analysis, { replay: h.replay, resolutions: h.resolutions, coverage: h.coverage, footer: { inputs: 4, ms: 1 } });
    const body = await post(c);
    // Every place a value reaches: a question, its details, must-fix, auto-decided, ignored, proposals and coverage.
    for (const part of ["## Q1.", "<details><summary>", "**Must fix**", "**Decided automatically**", "Not asked", "Unconfirmed rules", "Not compared"]) expect(body).toContain(part);
    expectInert(body, 1 + h.analysis.questions.length);
    // The values are still there to read, as code.
    const shown = codeText(render(body));
    for (const t of ["@mallory", "evil.example", "#123", "GH-123", "# fake heading", "<img", "<!-- specgap:pr-comment -->", "| a | b |"]) expect(shown, t).toContain(t);
  });

  it("render as text in QUESTIONS.md's question blocks and in the replay comment", () => {
    const h = hostile();
    for (const q of h.analysis.questions) expectInert(`<!-- specgap:pr-comment -->\n${q.visibleText}\n\n${q.detailsText}`, 1);
    const c = replayComment(h.replay, { lines: replayLines(h.replay, "en"), unsound: 0, footer: { inputs: 4, ms: 1 }, locale: "en" });
    expect(c.body).toContain("Cannot read properties");
    expectInert(c.body, 1);
  });
});

describe("the comment's size", () => {
  // One function whose original throws a different long message on each of 3,000 real inputs: 3,000 must-fix lines.
  const many = () => {
    const n = 3000;
    const msg = (i: number) => `Cannot read properties of undefined (reading 'x${i}') ${"…".repeat(200)}`;
    const b = bundle({
      sources: [{ id: "s", inputs: Array.from({ length: n }, (_, i) => ({ labels: [`order ${i} ${"#".repeat(100)}`] })), orig: Array.from({ length: n }, (_, i) => ({ throws: "TypeError", msg: msg(i) })), alts: { alt1: Array.from({ length: n }, () => ({ ok: 1 })) } }],
    });
    const rules = parseRules(readYaml(DEFAULT_RULES));
    return { analysis: analyze(b, rules), replay: replay(b, rules) };
  };

  it("stays within GitHub's 65,536 characters, however much the run found, and says what it left out", () => {
    const { analysis, replay: r } = many();
    const run = runComment(analysis, { replay: r, resolutions: [], footer: { inputs: 3000, ms: 1 } }).body;
    const rep = replayComment(r, { lines: replayLines(r, "en"), unsound: 0, footer: { inputs: 3000, ms: 1 }, locale: "en" }).body;
    for (const body of [run, rep]) {
      expect(body.length).toBeLessThanOrEqual(65_536);
      expect(body).toContain("**Must fix**");
      expect(body).toMatch(/\d+ more must-fix findings? (?:do|does) not fit/);
      expect(body).toContain("<sub>specgap ");
    }
  });
});
