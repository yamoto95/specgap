import { createHash } from "node:crypto";
import { basename } from "node:path";
import { type CacheEntry, type CacheLookup, lookup, readCacheDir, writeEntry } from "./cache.ts";
import type { Llm } from "./llm.ts";
import type { ChangedTarget, TargetKind } from "./targets.ts";

// Where alternatives come from: a directory written in advance (`--cached`), or the model, one call
// per target asking for every alternative at once, with the answers cached per function content hash.

export const DEFAULT_ALTERNATIVES = 5;

export interface Alternatives {
  lookup: CacheLookup["kind"];
  /** Alternative k is blocks[k - 1]. Empty when nothing usable was found. */
  blocks: string[];
  /** sha256 of model and prompt for generated alternatives. "" when they were written by hand. */
  promptHash: string;
  origin?: string;
  /** Set when this run asked the model. `problems` lists what in the answer could not be used. */
  generated?: { model: string; ms: number; problems: string[] };
  /** Why there are no alternatives: the call failed, or the answer held no usable block. */
  error?: string;
}

export interface AlternativeSource {
  readonly describe: string;
  forTarget(target: ChangedTarget): Promise<Alternatives>;
}

const fromEntry = (l: Extract<CacheLookup, { entry: CacheEntry }>, usable: boolean): Alternatives => ({
  lookup: l.kind,
  blocks: usable ? l.entry.alternatives : [],
  promptHash: l.entry.promptHash ?? "",
  ...(l.entry.origin ? { origin: l.entry.origin } : {}),
});

/** Reads `--cached <dir>` and never calls a model. A stale entry (the function changed since) yields no alternatives. */
export function cachedSource(dir: string): AlternativeSource & { entries: readonly CacheEntry[] } {
  const entries = readCacheDir(dir);
  return {
    describe: `cached alternatives (${basename(dir)}/)`,
    entries,
    async forTarget(t) {
      const l = lookup(entries, t);
      if (l.kind === "miss") return { lookup: "miss", blocks: [], promptHash: "" };
      return fromEntry(l, l.kind === "hit" || l.kind === "unpinned");
    },
  };
}

// ---- the prompt ----

const fence = (lang: string, parts: readonly string[]) => (parts.length ? `\`\`\`${lang}\n${parts.join("\n\n")}\n\`\`\`` : "(none)");

const KIND: Record<TargetKind, { what: (owner: string) => string; shape: (short: string) => string }> = {
  function: { what: () => "a function", shape: () => "" },
  arrow: { what: () => "a function written as an arrow function", shape: () => " Write it as a function declaration, although the original is an arrow function." },
  fnexpr: { what: () => "a function expression", shape: () => " Write it as a function declaration, although the original is a function expression." },
  method: {
    what: (owner) => `a method of \`${owner}\``,
    shape: (short) => ` Write the method as a plain function named \`${short}\`; \`this\` is still the object it belongs to.`,
  },
};

/**
 * The generation prompt. It holds what `target.context` holds and nothing else: the declaration with
 * its body removed, the imports and types it names, the module-level names it uses and the imported
 * values it calls, all without function bodies. No other function body and no test is in it.
 */
export function generationPrompt(t: ChangedTarget, count: number): string {
  const dot = t.name.lastIndexOf(".");
  const short = t.name.slice(dot + 1);
  const lang = /\.[cm]?tsx?$/.test(t.file) ? "ts" : "js";
  const k = KIND[t.kind];
  return `You are implementing a function whose body has been removed.

\`${t.name}\` is ${k.what(t.name.slice(0, Math.max(dot, 0)))} in ${t.file}. Its declaration, with its comments and with the body removed:
${fence(lang, [t.context.signature])}

The imports of ${t.file} it uses:
${fence(lang, t.context.imports)}

Types it refers to, from ${t.file} and the files it imports:
${fence(lang, t.context.types)}

Other top-level declarations of ${t.file} it uses (function bodies removed):
${fence(lang, t.context.locals)}

What it imports from other files of the project (function bodies removed):
${fence(lang, t.context.imported)}

Write ${count} independent alternative implementations of \`${short}\` that satisfy its name, signature, comments and the types above.
Write them as different competent developers would, each correct according to the contract as you understand it. Where the contract leaves an edge case open, different developers may reasonably decide it differently.
Output ONLY ${count} \`\`\`${lang} code blocks, nothing else. Each block must contain a complete standalone declaration \`function ${short}(...) { ... }\` with the same parameters and return type.${k.shape(short)} You may reference identifiers already declared or imported in the file. If you need a helper, declare it inside the function body. Do not include imports.`;
}

export const promptHash = (model: string, prompt: string) => createHash("sha256").update(`${model}\n${prompt}`).digest("hex");

// ---- the answer ----

export interface ParsedAlternatives {
  /** Usable blocks in answer order, at most `count`. */
  blocks: string[];
  /** Everything in the answer that was not used, one line each. */
  problems: string[];
}

const FENCE = /```[^\n]*\n([\s\S]*?)```/g;

/** One fenced block per alternative. A block without `function <name>(` is dropped and named in `problems`. */
export function parseAlternatives(text: string, name: string, count: number): ParsedAlternatives {
  const short = name.slice(name.lastIndexOf(".") + 1);
  const declares = new RegExp(`\\bfunction\\s*\\*?\\s*${short.replace(/\$/g, "\\$")}\\s*[(<]`);
  const all = [...text.matchAll(FENCE)].map((m) => m[1]!.trim());
  if (!all.length) return { blocks: [], problems: [`the answer has no code block: ${JSON.stringify(text.trim().slice(0, 120))}`] };
  const problems: string[] = [];
  const usable: string[] = [];
  all.forEach((b, i) => {
    if (declares.test(b)) usable.push(b);
    else problems.push(`block ${i + 1} declares no \`function ${short}(...)\`, so it was dropped`);
  });
  if (usable.length > count) problems.push(`the answer has ${usable.length} usable blocks; the first ${count} were kept`);
  else if (usable.length < count) problems.push(`asked for ${count} alternatives, got ${usable.length} usable blocks`);
  return { blocks: usable.slice(0, count), problems };
}

// ---- generation with the cache ----

export interface GeneratingOptions {
  llm: Llm;
  /** Read at the start and written per target as answers arrive. Created when absent. */
  cacheDir: string;
  count?: number;
}

/**
 * Asks the model only for the targets the cache cannot answer: a hit costs no call. An answer with at
 * least one usable block is written to the cache. An answer with none is reported and not cached, so
 * the next run asks again.
 */
export function generatingSource(o: GeneratingOptions): AlternativeSource {
  const count = o.count ?? DEFAULT_ALTERNATIVES;
  const entries = readCacheDir(o.cacheDir, "empty");
  return {
    describe: `alternatives generated by ${o.llm.model} through ${o.llm.backend.name}`,
    async forTarget(t) {
      const prompt = generationPrompt(t, count);
      const hash = promptHash(o.llm.model, prompt);
      const found = lookup(entries, t, o.llm.model);
      // A generated entry records what the model was shown: the function, the types and helpers it uses,
      // the count. When that changed, the alternatives answer another question.
      const l = (found.kind === "hit" || found.kind === "unpinned") && found.entry.promptHash !== undefined && found.entry.promptHash !== hash ? { kind: "stale" as const, entry: found.entry } : found;
      if (l.kind === "hit" || l.kind === "unpinned") return fromEntry(l, true);
      const base: Alternatives = { lookup: l.kind, blocks: [], promptHash: hash };
      const t0 = performance.now();
      let text: string;
      try {
        text = await o.llm.call("generate", prompt);
      } catch (e) {
        return { ...base, error: `generation failed: ${(e as Error).message}` };
      }
      const parsed = parseAlternatives(text, t.name, count);
      const generated = { model: o.llm.model, ms: Math.round(performance.now() - t0), problems: parsed.problems };
      if (!parsed.blocks.length) return { ...base, generated, error: "the answer held no usable alternative, so nothing was cached" };
      const origin = `generated by ${o.llm.model} through ${o.llm.backend.name}`;
      writeEntry(o.cacheDir, { target: t.id, hash: t.hash, model: o.llm.model, promptHash: hash, origin, alternatives: parsed.blocks }, l.kind === "stale" ? l.entry : undefined);
      return { ...base, blocks: parsed.blocks, origin, generated };
    },
  };
}
