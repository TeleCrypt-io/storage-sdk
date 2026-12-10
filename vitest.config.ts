import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Runtime credentials must never enter retained evidence for secret-free runs.
    onConsoleLog: () => process.env.HARNESS_SECRET_FREE_EVIDENCE === "1" ? false : undefined,
    globalSetup: ["./test/harness/globalSetup.ts"],
    // The functional files share one disposable Matrix/MAS/Postgres stack.
    // Running them in parallel makes independent tests contend for the same
    // service resources and turns otherwise healthy cases into timeouts.
    fileParallelism: false,
    retry: 0,
    testTimeout: 30000,
    hookTimeout: 30000,
    exclude: ["**/node_modules/**"],
  },
});
