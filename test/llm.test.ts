import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AnthropicClient, anthropicApi, claudeCli, DEFAULT_MODEL, Llm, LlmError, type LlmBackend } from "../src/index.ts";

// The backends are what leaves the machine, so what they send is behavior: the claude CLI is replaced by a
// script that records how it was started, and the Anthropic client by an object that records the request.

const dir = mkdtempSync(join(tmpdir(), "specgap-llm-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A stand-in for `claude`: records argv, cwd, stdin and whether it saw a key, then answers as FAKE_MODE says. */
const fake = join(dir, "claude");
writeFileSync(
  fake,
  `#!/usr/bin/env node
const fs = require("node:fs");
let stdin = "";
process.stdin.on("data", (d) => (stdin += d));
process.stdin.on("end", () => {
  fs.writeFileSync(process.env.FAKE_LOG, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), entries: fs.readdirSync(process.cwd()), key: process.env.ANTHROPIC_API_KEY ?? null, stdin }));
  if (process.env.FAKE_MODE === "login") { process.stdout.write("Invalid API key · Please run /login\\n"); process.exit(1); }
  if (process.env.FAKE_MODE === "crash") { process.stderr.write("boom\\n"); process.exit(3); }
  process.stdout.write("\`\`\`ts\\nfunction f() { return 1; }\\n\`\`\`\\n");
});
`,
);
chmodSync(fake, 0o755);
const log = join(dir, "log.json");

describe("claude CLI backend", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-should-not-leak";
    process.env.FAKE_LOG = log;
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  it("sends the prompt on stdin to print mode, with no tools, from an empty directory, without the API key", async () => {
    process.env.FAKE_MODE = "answer";
    const out = await claudeCli({ bin: fake }).complete("write five alternatives");
    expect(out).toContain("function f()");
    const seen = JSON.parse(readFileSync(log, "utf8")) as { argv: string[]; cwd: string; entries: string[]; key: string | null; stdin: string };
    expect(seen.stdin).toBe("write five alternatives");
    expect(seen.key).toBeNull();
    expect(seen.entries).toEqual([]);
    expect(seen.cwd).not.toBe(process.cwd());
    expect(seen.argv.slice(0, 3)).toEqual(["-p", "--output-format", "text"]);
    expect(seen.argv[seen.argv.indexOf("--model") + 1]).toBe(DEFAULT_MODEL);
    expect(seen.argv[seen.argv.indexOf("--tools") + 1]).toBe("");
  });

  it("reports a login prompt as an auth error, and the Llm then stops calling", async () => {
    process.env.FAKE_MODE = "login";
    const llm = new Llm(claudeCli({ bin: fake }), { concurrency: 2 });
    await expect(llm.call("generate", "p")).rejects.toMatchObject({ kind: "auth" });
    rmSync(log, { force: true });
    process.env.FAKE_MODE = "answer";
    await expect(llm.call("resolve", "p")).rejects.toMatchObject({ kind: "auth" });
    expect(() => readFileSync(log)).toThrow();
    expect(llm.stats()).toMatchObject({ calls: { generate: 1, resolve: 0 }, failed: 1, stopped: expect.stringContaining("login") });
  });

  it("reports a failing CLI with its exit code and stderr", async () => {
    process.env.FAKE_MODE = "crash";
    await expect(claudeCli({ bin: fake }).complete("p")).rejects.toThrow(/exited 3: boom/);
  });
});

describe("Anthropic API backend", () => {
  const message = (over: Partial<Anthropic.Beta.BetaMessage>) =>
    ({ model: DEFAULT_MODEL, stop_reason: "end_turn", stop_details: null, content: [{ type: "text", text: "a" }, { type: "text", text: "b" }], ...over }) as Anthropic.Beta.BetaMessage;
  const client = (answer: () => Anthropic.Beta.BetaMessage, sent: unknown[] = []) =>
    ({ beta: { messages: { stream: (p: unknown) => (sent.push(p), { finalMessage: async () => answer() }) } } }) satisfies AnthropicClient;

  it("streams one user message to the strongest model at high effort, with the default refusal fallback", async () => {
    const sent: unknown[] = [];
    const out = await anthropicApi({ client: client(() => message({}), sent) }).complete("the prompt");
    expect(out).toBe("ab");
    expect(sent).toEqual([
      expect.objectContaining({
        model: "claude-fable-5-2",
        fallbacks: "default",
        betas: ["server-side-fallback-2026-07-01"],
        output_config: { effort: "high" },
        messages: [{ role: "user", content: "the prompt" }],
      }),
    ]);
  });

  it("turns a refusal and a cut-off answer into errors instead of returning partial text", async () => {
    await expect(anthropicApi({ client: client(() => message({ stop_reason: "refusal" })) }).complete("p")).rejects.toMatchObject({ kind: "failed" });
    await expect(anthropicApi({ client: client(() => message({ stop_reason: "max_tokens" })) }).complete("p")).rejects.toThrow(/max_tokens/);
  });

  it("treats rejected credentials as an auth error", async () => {
    const bad = client(() => {
      throw new Anthropic.AuthenticationError(401, { type: "error" }, "invalid x-api-key", new Headers());
    });
    await expect(anthropicApi({ client: bad }).complete("p")).rejects.toMatchObject({ kind: "auth" });
  });
});

describe("Llm", () => {
  const slow = (seen: { now: number; max: number; calls: number }): LlmBackend => ({
    name: "claude-cli",
    model: "m",
    async complete(p) {
      seen.calls++;
      seen.max = Math.max(seen.max, ++seen.now);
      await new Promise((r) => setTimeout(r, 15));
      seen.now--;
      return p;
    },
  });

  it("never has more calls in flight than the limit", async () => {
    const seen = { now: 0, max: 0, calls: 0 };
    const llm = new Llm(slow(seen), { concurrency: 2 });
    const out = await Promise.all(Array.from({ length: 7 }, (_, i) => llm.call(i % 2 ? "resolve" : "generate", String(i))));
    expect(out).toEqual(["0", "1", "2", "3", "4", "5", "6"]);
    expect(seen.max).toBe(2);
    expect(llm.stats().calls).toEqual({ generate: 4, resolve: 3 });
  });

  it("refuses calls past the cap without reaching the backend", async () => {
    const seen = { now: 0, max: 0, calls: 0 };
    const llm = new Llm(slow(seen), { concurrency: 4, maxCalls: 2 });
    const out = await Promise.allSettled([llm.call("generate", "a"), llm.call("generate", "b"), llm.call("resolve", "c")]);
    expect(out.map((o) => o.status)).toEqual(["fulfilled", "fulfilled", "rejected"]);
    expect((out[2] as PromiseRejectedResult).reason).toBeInstanceOf(LlmError);
    expect((out[2] as PromiseRejectedResult).reason.kind).toBe("cap");
    expect(seen.calls).toBe(2);
  });
});
