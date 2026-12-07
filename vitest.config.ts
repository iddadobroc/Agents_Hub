import { defineConfig } from "vitest/config";

// Each test file opens its own embedded PGlite database; with many files in parallel that is slow on Windows,
// so allow generous timeouts instead of failing on load.
// Tests never read the local .env (owner, models, accounts): dotenv/config is pointed at a file that doesn't exist.
export default defineConfig({
  test: { testTimeout: 60_000, hookTimeout: 120_000, env: { DOTENV_CONFIG_PATH: ".env.tests-ignore-this" } },
});
