import { readFileSync } from "node:fs";
import { COMMENT_MARKER } from "./comment.ts";
import { UserError } from "./errors.ts";

// The one pull request comment, through the GitHub REST API: find the comment the bot posted, by its
// author and its marker, and edit it, or create it. The pull request comes from the Actions environment.

/** The login GitHub gives the workflow's own token. */
export const DEFAULT_AUTHOR = "github-actions[bot]";

export interface PullRequest {
  /** The REST API root, `https://api.github.com` unless GITHUB_API_URL says otherwise (GitHub Enterprise). */
  api: string;
  owner: string;
  repo: string;
  number: number;
}

/** Reads the pull request from GITHUB_EVENT_PATH and GITHUB_REPOSITORY. */
export function pullRequestFromEnv(env: NodeJS.ProcessEnv = process.env): PullRequest {
  const path = env.GITHUB_EVENT_PATH;
  if (!path) throw new UserError("comment needs GITHUB_EVENT_PATH: run it in a GitHub Actions job, or use --dry-run");
  const event = JSON.parse(readFileSync(path, "utf8")) as { pull_request?: { number?: number }; repository?: { full_name?: string } };
  const number = event.pull_request?.number;
  if (typeof number !== "number") throw new UserError(`the event in ${path} is not a pull request event; trigger the workflow on pull_request`);
  const full = env.GITHUB_REPOSITORY ?? event.repository?.full_name;
  const [owner, repo] = (full ?? "").split("/");
  if (!owner || !repo) throw new UserError("comment needs GITHUB_REPOSITORY (owner/repo)");
  return { api: (env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/+$/, ""), owner, repo, number };
}

export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>;

interface IssueComment {
  id: number;
  body?: string | null;
  html_url: string;
  user?: { login?: string } | null;
}

const PER_PAGE = 100;

/**
 * Edits the comment that `author` posted with the marker, or creates one. Never posts a second comment.
 * The marker alone is not enough: anyone who can comment can copy it into a comment of their own.
 */
export async function upsertComment(
  pr: PullRequest,
  token: string,
  body: string,
  fetchFn: Fetch = fetch as unknown as Fetch,
  author = DEFAULT_AUTHOR,
): Promise<{ action: "created" | "updated"; id: number; url: string }> {
  if (!token) throw new UserError("comment needs a token in GITHUB_TOKEN (the workflow's github.token works with `permissions: pull-requests: write`)");
  const headers = { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "specgap", "Content-Type": "application/json" };
  const call = async <T>(method: string, path: string, payload?: object): Promise<T> => {
    const res = await fetchFn(`${pr.api}${path}`, { method, headers, ...(payload ? { body: JSON.stringify(payload) } : {}) });
    if (!res.ok) {
      const hint = res.status === 403 || res.status === 404 ? " (the token needs `pull-requests: write`; a pull request from a fork gets a read-only token)" : "";
      throw new UserError(`GitHub answered ${res.status} to ${method} ${path}${hint}: ${(await res.text()).slice(0, 300)}`);
    }
    return (await res.json()) as T;
  };
  const base = `/repos/${pr.owner}/${pr.repo}`;
  for (let page = 1; ; page++) {
    const comments = await call<IssueComment[]>("GET", `${base}/issues/${pr.number}/comments?per_page=${PER_PAGE}&page=${page}`);
    const mine = comments.find((c) => c.user?.login === author && c.body?.includes(COMMENT_MARKER));
    if (mine) {
      const c = await call<IssueComment>("PATCH", `${base}/issues/comments/${mine.id}`, { body });
      return { action: "updated", id: c.id, url: c.html_url };
    }
    if (comments.length < PER_PAGE) break;
  }
  const c = await call<IssueComment>("POST", `${base}/issues/${pr.number}/comments`, { body });
  return { action: "created", id: c.id, url: c.html_url };
}
