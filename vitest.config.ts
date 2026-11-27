import { defineConfig } from "vitest/config";

// Each test file opens its own embedded PGlite database; with many files in parallel that is slow on Windows,
// so allow generous timeouts instead of failing on load.
export default defineConfig({
  test: { testTimeout: 60_000, hookTimeout: 120_000 },
});
