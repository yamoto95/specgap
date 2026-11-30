import type { SpecgapConfig } from "../../src/index.ts";

// specgap on its own source: five functions that decide what gets asked, fed the real inputs that
// make-inputs.ts builds from the public acceptance fixtures. Their outputs are read by the next stage
// of the pipeline, so the audience is `machine`.
const jsonl = (name: string) => ({ jsonl: `docs/dogfood/inputs/${name}.jsonl`, encoding: "specgap" as const });
const fn = (file: string, name: string) => ({ kind: "function" as const, file, export: name });

export default {
  resolve: { docs: ["README.md", "docs/DESIGN.md"] },
  inputs: [
    { id: "classify-leaf", entry: fn("src/diff.ts", "classifyLeaf"), audience: "machine", load: jsonl("classify-leaf") },
    { id: "detect-safety", entry: fn("src/safety.ts", "detectSafety"), audience: "machine", load: jsonl("detect-safety") },
    { id: "apply-rules", entry: fn("src/rules.ts", "applyRules"), audience: "machine", load: jsonl("apply-rules") },
    { id: "verify-quote", entry: fn("src/resolve.ts", "verifyQuote"), audience: "machine", load: jsonl("verify-quote") },
    { id: "groups", entry: fn("src/group.ts", "groups"), audience: "machine", load: jsonl("groups") },
  ],
} satisfies SpecgapConfig;
