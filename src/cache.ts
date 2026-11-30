import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { UserError } from "./errors.ts";
import type { TargetId } from "./types.ts";

// Cached alternatives: one JSON file per target in a directory. File names do not matter.
//
//   { "format": "specgap/alternatives@1",
//     "target": "src/orders.ts#topSellers",
//     "hash": "<Target hash when the alternatives were written>",   // optional
//     "model": "claude-fable-5-2",                                   // generated entries only
//     "promptHash": "<sha256 of model and prompt>",                  // generated entries only
//     "origin": "hand-written for the README demo",
//     "alternatives": ["function topSellers(orders, n) { ... }", ...] }
//
// Each alternative is a standalone `function <name>(...) { ... }` declaration, plus any helper
// declarations it needs. A method is written as a plain function named after the method.
// The alternatives are alt1, alt2, ... in array order.

export const ALTERNATIVES_FORMAT = "specgap/alternatives@1";

const entrySchema = z.strictObject({
  format: z.literal(ALTERNATIVES_FORMAT),
  target: z.string().regex(/^.+#.+$/, "target is `${file}#${name}`"),
  hash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  model: z.string().min(1).optional(),
  promptHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  origin: z.string().optional(),
  alternatives: z.array(z.string().min(1)).min(1),
});

export interface CacheEntry {
  target: TargetId;
  /** Absent: the entry applies to whatever the function's text is now. */
  hash?: string;
  /** The model that wrote the alternatives. Absent for hand-written entries. */
  model?: string;
  promptHash?: string;
  origin?: string;
  alternatives: string[];
  file: string;
}

/** One line naming the file and the first thing wrong with it. */
function invalid(path: string, e: unknown): UserError {
  const issue = e instanceof z.ZodError ? e.issues[0] : undefined;
  const what = issue ? `${issue.path.length ? issue.path.join(".") + ": " : ""}${issue.message}` : (e as Error).message;
  return new UserError(`${path} is not a ${ALTERNATIVES_FORMAT} entry (${what})`);
}

/** Reads every entry of a cache directory. `missing: "empty"` treats an absent directory as an empty cache. */
export function readCacheDir(dir: string, missing: "error" | "empty" = "error"): CacheEntry[] {
  if (!existsSync(dir)) {
    if (missing === "empty") return [];
    throw new UserError(`${dir}: no such directory of cached alternatives`);
  }
  if (!statSync(dir).isDirectory()) throw new UserError(`${dir} is not a directory of cached alternatives`);
  const entries: CacheEntry[] = [];
  const seen = new Set<string>();
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
    const path = join(dir, f);
    let e: z.infer<typeof entrySchema>;
    try {
      e = entrySchema.parse(JSON.parse(readFileSync(path, "utf8")));
    } catch (err) {
      throw invalid(path, err);
    }
    if (seen.has(e.target)) throw new UserError(`${path}: a second entry for ${e.target}`);
    seen.add(e.target);
    const optional = Object.fromEntries(Object.entries({ hash: e.hash, model: e.model, promptHash: e.promptHash, origin: e.origin }).filter(([, v]) => v !== undefined));
    entries.push({ target: e.target as TargetId, ...optional, alternatives: e.alternatives, file: path });
  }
  return entries;
}

export type CacheLookup =
  | { kind: "hit"; entry: CacheEntry }
  | { kind: "unpinned"; entry: CacheEntry }
  /**
   * The function changed since its alternatives were written, another model wrote them, or (when
   * generating) the prompt they were written for differs from today's. They are not used.
   */
  | { kind: "stale"; entry: CacheEntry }
  | { kind: "miss" };

/** `model`: the model the run generates with. An entry another model wrote is stale; a hand-written one is not. */
export function lookup(entries: readonly CacheEntry[], target: { id: TargetId; hash: string }, model?: string): CacheLookup {
  const entry = entries.find((e) => e.target === target.id);
  if (!entry) return { kind: "miss" };
  if (model !== undefined && entry.model !== undefined && entry.model !== model) return { kind: "stale", entry };
  if (entry.hash === undefined) return { kind: "unpinned", entry };
  return entry.hash === target.hash ? { kind: "hit", entry } : { kind: "stale", entry };
}

/** A file name that is readable and unique per target id. */
export const entryFileName = (target: TargetId) =>
  `${target.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80)}-${createHash("sha256").update(target).digest("hex").slice(0, 8)}.json`;

/**
 * Writes one target's entry, replacing the file an earlier entry for the same target used.
 * The write goes through a temporary file and a rename, so a crash never leaves half an entry.
 */
export function writeEntry(dir: string, entry: Omit<CacheEntry, "file">, previous?: CacheEntry): CacheEntry {
  mkdirSync(dir, { recursive: true });
  const file = previous?.file ?? join(dir, entryFileName(entry.target));
  const { target, alternatives, ...rest } = entry;
  const doc = { format: ALTERNATIVES_FORMAT, target, ...rest, alternatives };
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n");
  renameSync(tmp, file);
  return { ...entry, file };
}
