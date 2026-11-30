import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 60_000,
    // In a GitHub Actions job, its own event would decide what the comments under test may show. The
    // tests that need an event write their own.
    env: { GITHUB_EVENT_PATH: "", GITHUB_ACTIONS: "" },
  },
});
