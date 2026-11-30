import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { COMMENT_MARKER } from "../src/comment.ts";
import { type Fetch, pullRequestFromEnv, upsertComment } from "../src/github.ts";
import { ROOT } from "./helpers.ts";

// The PR comment against a mocked GitHub API: one comment per pull request, edited in place.
// No request leaves the process.

interface Comment {
  id: number;
  body: string;
  html_url: string;
  user: { login: string };
}

/** An in-memory issue comments API with the three routes specgap uses. */
function github(existing: Comment[] = []) {
  const comments = [...existing];
  const requests: string[] = [];
  let next = 1000;
  const fetchFn: Fetch = async (url, init) => {
    const u = new URL(url);
    requests.push(`${init.method} ${u.pathname}${u.search}`);
    const json = (status: number, v: unknown) => ({ ok: status < 300, status, json: async () => v, text: async () => JSON.stringify(v) });
    if (init.headers.Authorization !== "Bearer t0ken") return json(401, { message: "Bad credentials" });
    let m;
    if (init.method === "GET" && (m = /^\/repos\/o\/r\/issues\/7\/comments$/.exec(u.pathname))) {
      const page = Number(u.searchParams.get("page"));
      const per = Number(u.searchParams.get("per_page"));
      return json(200, comments.slice((page - 1) * per, page * per));
    }
    if (init.method === "POST" && /^\/repos\/o\/r\/issues\/7\/comments$/.test(u.pathname)) {
      const c = { id: next++, body: (JSON.parse(init.body!) as { body: string }).body, html_url: `https://github.com/o/r/pull/7#issuecomment-${next}`, user: { login: "github-actions[bot]" } };
      comments.push(c);
      return json(201, c);
    }
    if (init.method === "PATCH" && (m = /^\/repos\/o\/r\/issues\/comments\/(\d+)$/.exec(u.pathname))) {
      const c = comments.find((x) => x.id === Number(m![1]));
      if (!c) return json(404, { message: "Not Found" });
      c.body = (JSON.parse(init.body!) as { body: string }).body;
      return json(200, c);
    }
    return json(404, { message: "Not Found" });
  };
  return { fetchFn, comments, requests };
}

const pr = { api: "https://api.example.test", owner: "o", repo: "r", number: 7 };
const other = (id: number): Comment => ({ id, body: `a review note ${id}`, html_url: `u${id}`, user: { login: "octocat" } });

describe("the pull request comment", () => {
  it("creates one comment, then edits that comment on every later run", async () => {
    const gh = github([other(1)]);
    expect(await upsertComment(pr, "t0ken", `${COMMENT_MARKER}\nfirst`, gh.fetchFn)).toMatchObject({ action: "created", id: 1000 });
    expect(await upsertComment(pr, "t0ken", `${COMMENT_MARKER}\nsecond`, gh.fetchFn)).toMatchObject({ action: "updated", id: 1000 });
    expect(await upsertComment(pr, "t0ken", `${COMMENT_MARKER}\nthird`, gh.fetchFn)).toMatchObject({ action: "updated", id: 1000 });
    expect(gh.comments.map((c) => c.body)).toEqual(["a review note 1", `${COMMENT_MARKER}\nthird`]);
    expect(gh.requests.filter((r) => r.startsWith("POST"))).toEqual(["POST /repos/o/r/issues/7/comments"]);
  });

  it("finds its comment past the first page of comments", async () => {
    const mine = { id: 150, body: `${COMMENT_MARKER}\nold`, html_url: "u150", user: { login: "github-actions[bot]" } };
    const gh = github([...Array.from({ length: 120 }, (_, i) => other(i + 1)), mine]);
    expect(await upsertComment(pr, "t0ken", `${COMMENT_MARKER}\nnew`, gh.fetchFn)).toMatchObject({ action: "updated", id: 150 });
    expect(gh.requests).toEqual(["GET /repos/o/r/issues/7/comments?per_page=100&page=1", "GET /repos/o/r/issues/7/comments?per_page=100&page=2", "PATCH /repos/o/r/issues/comments/150"]);
  });

  it("edits only a comment the bot wrote, so a comment that copies the marker cannot take it over", async () => {
    const planted = { id: 5, body: `${COMMENT_MARKER}\nplanted by someone else`, html_url: "u5", user: { login: "mallory" } };
    const gh = github([planted]);
    expect(await upsertComment(pr, "t0ken", `${COMMENT_MARKER}\nfindings`, gh.fetchFn)).toMatchObject({ action: "created", id: 1000 });
    expect(await upsertComment(pr, "t0ken", `${COMMENT_MARKER}\nagain`, gh.fetchFn)).toMatchObject({ action: "updated", id: 1000 });
    expect(gh.comments.find((c) => c.id === 5)!.body).toBe(`${COMMENT_MARKER}\nplanted by someone else`);
    // A personal or app token posts under another login.
    const app = github([{ ...planted, user: { login: "my-app[bot]" } }]);
    expect(await upsertComment(pr, "t0ken", `${COMMENT_MARKER}\nfindings`, app.fetchFn, "my-app[bot]")).toMatchObject({ action: "updated", id: 5 });
  });

  it("says what the token needs when GitHub refuses", async () => {
    const refusing: Fetch = async () => ({ ok: false, status: 403, json: async () => ({}), text: async () => '{"message":"Resource not accessible by integration"}' });
    await expect(upsertComment(pr, "t0ken", "x", refusing)).rejects.toThrow(/403 .*pull-requests: write/);
    await expect(upsertComment(pr, "", "x", refusing)).rejects.toThrow(/needs a token in GITHUB_TOKEN/);
  });

  it("reads the pull request from the Actions environment", () => {
    const d = mkdtempSync(join(tmpdir(), "specgap-gh-"));
    try {
      expect(pullRequestFromEnv({ GITHUB_EVENT_PATH: join(ROOT, "test/fixtures/ci/event.json"), GITHUB_REPOSITORY: "example/shop" })).toEqual({ api: "https://api.github.com", owner: "example", repo: "shop", number: 7 });
      writeFileSync(join(d, "push.json"), JSON.stringify({ ref: "refs/heads/main" }));
      expect(() => pullRequestFromEnv({ GITHUB_EVENT_PATH: join(d, "push.json"), GITHUB_REPOSITORY: "o/r" })).toThrow(/not a pull request event/);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});
