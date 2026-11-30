import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { detectSafety, type Value } from "../../src/index.ts";
import { FIXTURES, readJson } from "../helpers.ts";

// Edge cases of the safety floor: each probe is an outcome and the kind of event the floor must report for it, or none.

const { probes } = readJson<{ probes: { outcome: Value; expected: string | null }[] }>(join(FIXTURES, "dogfood-edge/probes.json"));

describe("dogfood edge probes", () => {
  it.each(probes.map((p) => [JSON.stringify(p.outcome), p] as const))("%s", (_, p) => {
    expect(detectSafety(p.outcome)?.kind ?? null).toBe(p.expected);
  });
});
