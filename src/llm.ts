import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";

// LLM backends. A backend turns one prompt into one text answer. `Llm` wraps a backend with what
// every call shares: the concurrency limit, the call cap, the stop after a login failure, and the
// counts the report shows. The generator and the resolver only ever see an `Llm`.

/** The default model for generation and the resolver. `--model` overrides it. */
export const DEFAULT_MODEL = "claude-fable-5-2";
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];
export const BACKENDS = ["anthropic-api", "claude-cli"] as const;
export type BackendName = (typeof BACKENDS)[number];
export type Purpose = "generate" | "resolve";

export interface LlmBackend {
  readonly name: BackendName;
  readonly model: string;
  complete(prompt: string): Promise<string>;
}

/**
 * The backend gave no answer. `auth`: no later call can work either (not logged in, no key, no SDK),
 * so the run stops calling. `cap`: the run's call cap is used up. `failed`: this call only.
 */
export class LlmError extends Error {
  override name = "LlmError";
  readonly kind: "auth" | "cap" | "failed";
  constructor(message: string, kind: LlmError["kind"]) {
    super(message);
    this.kind = kind;
  }
}

// ---- claude CLI ----

export interface ClaudeCliOptions {
  model?: string;
  effort?: Effort;
  /** The executable. Default `claude` from PATH. */
  bin?: string;
  timeoutMs?: number;
}

const LOGIN = /not logged in|please run \/login|\/login|log ?in to|invalid api key|authenticat|oauth token/i;

/**
 * The user's own `claude` CLI, unmodified, in print mode with no tools, from a fresh empty directory
 * (it cannot read the project or its tests), with ANTHROPIC_API_KEY removed so it uses the login.
 * `--safe-mode` keeps the user's CLAUDE.md, skills, hooks and MCP servers out of the prompt.
 */
export function claudeCli(o: ClaudeCliOptions = {}): LlmBackend {
  const model = o.model ?? DEFAULT_MODEL;
  const bin = o.bin ?? "claude";
  const timeoutMs = o.timeoutMs ?? 15 * 60_000;
  const args = ["-p", "--output-format", "text", "--model", model, "--tools", "", "--no-session-persistence", "--safe-mode", ...(o.effort ? ["--effort", o.effort] : [])];
  return {
    name: "claude-cli",
    model,
    complete(prompt) {
      const cwd = mkdtempSync(join(tmpdir(), "specgap-llm-"));
      const env = { ...process.env };
      delete env.ANTHROPIC_API_KEY;
      return new Promise<string>((resolve, reject) => {
        const child = spawn(bin, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
        let out = "";
        let err = "";
        child.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
        child.stderr.setEncoding("utf8").on("data", (d: string) => (err += d));
        const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
        const done = () => {
          clearTimeout(timer);
          rmSync(cwd, { recursive: true, force: true });
        };
        child.on("error", (e) => {
          done();
          reject(new LlmError(`cannot run ${bin}: ${e.message}`, (e as NodeJS.ErrnoException).code === "ENOENT" ? "auth" : "failed"));
        });
        child.on("close", (code, signal) => {
          done();
          const head = `${out.slice(0, 500)}\n${err.slice(0, 500)}`;
          // A real answer holds a code fence or a JSON object; a login prompt holds neither.
          if (LOGIN.test(head) && !/```|\{/.test(out)) return reject(new LlmError(`${bin} asks for a login: ${oneLine(head)}`, "auth"));
          if (signal) return reject(new LlmError(`${bin} was stopped (${signal}) after ${Math.round(timeoutMs / 1000)} s`, "failed"));
          if (code !== 0) return reject(new LlmError(`${bin} exited ${code}: ${oneLine(err || out)}`, "failed"));
          resolve(out);
        });
        child.stdin.on("error", () => {});
        child.stdin.end(prompt);
      });
    },
  };
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 300);

// ---- Anthropic API ----

type Sdk = typeof import("@anthropic-ai/sdk");

/** The answer fields this backend reads. */
export interface AnthropicMessage {
  model: string;
  stop_reason: string | null;
  stop_details?: { category?: string | null } | null;
  content: readonly { type: string; text?: string }[];
}

/**
 * The part of an Anthropic client this backend calls. It is written out here, so the published types do
 * not import the optional SDK. `connect` checks that the SDK's client fits it.
 */
export interface AnthropicClient {
  beta: { messages: { stream(params: object): { finalMessage(): Promise<AnthropicMessage> } } };
}

export interface AnthropicApiOptions {
  model?: string;
  /** Default `high`. */
  effort?: Effort;
  maxTokens?: number;
  /** Replaces `new Anthropic()`, for tests. The SDK module is still loaded for its error classes. */
  client?: AnthropicClient;
}

async function loadSdk(): Promise<Sdk> {
  try {
    return await import("@anthropic-ai/sdk");
  } catch {
    throw new LlmError("--backend anthropic-api needs the optional dependency @anthropic-ai/sdk (npm install @anthropic-ai/sdk)", "auth");
  }
}

/** The Messages API with the user's own credentials (ANTHROPIC_API_KEY or another source the SDK reads). */
export function anthropicApi(o: AnthropicApiOptions = {}): LlmBackend {
  const model = o.model ?? DEFAULT_MODEL;
  let ready: Promise<{ sdk: Sdk; client: AnthropicClient }> | undefined;
  const connect = async () => {
    const sdk = await loadSdk();
    try {
      const client: AnthropicClient = o.client ?? (new sdk.default() satisfies AnthropicClient);
      return { sdk, client };
    } catch (e) {
      throw new LlmError(`cannot create an Anthropic client: ${(e as Error).message}`, "auth");
    }
  };
  return {
    name: "anthropic-api",
    model,
    async complete(prompt) {
      const { sdk, client } = await (ready ??= connect());
      // Typed against the SDK here, where the type does not reach the published declarations.
      const params = {
        model,
        max_tokens: o.maxTokens ?? 64_000,
        // A policy decline is retried server-side on the model's default fallback, inside the same call.
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        output_config: { effort: o.effort ?? "high" },
        messages: [{ role: "user", content: prompt }],
      } satisfies Parameters<Anthropic["beta"]["messages"]["stream"]>[0];
      let msg: AnthropicMessage;
      try {
        msg = await client.beta.messages.stream(params).finalMessage();
      } catch (e) {
        if (e instanceof sdk.AuthenticationError || e instanceof sdk.PermissionDeniedError) throw new LlmError(`the Anthropic API refused the credentials: ${e.message}`, "auth");
        if (e instanceof sdk.APIError) throw new LlmError(`the Anthropic API failed (${e.status ?? "no status"}): ${e.message}`, "failed");
        // With no key the SDK throws a plain Error before any request: no later call can work either.
        if (e instanceof Error && /authentication method|api ?key|credentials/i.test(e.message)) throw new LlmError(`no Anthropic credentials (set ANTHROPIC_API_KEY): ${e.message}`, "auth");
        throw e;
      }
      if (msg.stop_reason === "refusal") throw new LlmError(`${msg.model} declined the request (${msg.stop_details?.category ?? "no category"})`, "failed");
      if (msg.stop_reason === "max_tokens") throw new LlmError(`${msg.model} hit max_tokens; the answer is cut off`, "failed");
      return msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    },
  };
}

// ---- the shared wrapper ----

export interface LlmOptions {
  /** Calls in flight at once, across the generator and the resolver. */
  concurrency: number;
  /** Calls the run may start. Later calls fail with kind `cap`. */
  maxCalls?: number;
}

export interface LlmStats {
  backend: BackendName;
  model: string;
  calls: Record<Purpose, number>;
  failed: number;
  /** Set once a call reported a login or credential problem. No call starts after it. */
  stopped: string | null;
}

export class Llm {
  readonly backend: LlmBackend;
  private readonly opts: LlmOptions;
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  private started = 0;
  private readonly counts: Record<Purpose, number> = { generate: 0, resolve: 0 };
  private failed = 0;
  private authError: LlmError | null = null;

  constructor(backend: LlmBackend, opts: LlmOptions) {
    if (!(opts.concurrency >= 1)) throw new Error("concurrency must be at least 1");
    this.backend = backend;
    this.opts = opts;
  }

  get model(): string {
    return this.backend.model;
  }

  async call(purpose: Purpose, prompt: string): Promise<string> {
    // A freed slot passes straight to the next waiter, so `active` never exceeds the limit.
    if (this.active < this.opts.concurrency) this.active++;
    else await new Promise<void>((r) => this.waiting.push(r));
    try {
      if (this.authError) throw this.authError;
      if (this.opts.maxCalls !== undefined && this.started >= this.opts.maxCalls) throw new LlmError(`the call cap of ${this.opts.maxCalls} is used up`, "cap");
      this.started++;
      this.counts[purpose]++;
      try {
        return await this.backend.complete(prompt);
      } catch (e) {
        this.failed++;
        if (e instanceof LlmError && e.kind === "auth") this.authError ??= e;
        throw e;
      }
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }

  stats(): LlmStats {
    return { backend: this.backend.name, model: this.model, calls: { ...this.counts }, failed: this.failed, stopped: this.authError?.message ?? null };
  }
}
