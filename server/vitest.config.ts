import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // The first test in a file that reaches the tool registry loads all of it:
    // over vitest's default 5 s when the whole suite runs in parallel.
    // Since vitest 3 the limit also holds for synchronous tests, which vitest 2 never timed.
    // The image and audio tests are synchronous and run up to about 55 s on CI's
    // Windows runners under coverage, so the limit leaves them about twice that.
    testTimeout: 120_000,
    // Keeps the GPU probe (PowerShell) out of every test file.
    setupFiles: ["./test/setup-resources.ts"],
    // `npm run test:coverage` (CI, Windows / Node 22) fails below this baseline:
    // about a point under what vitest 4 measured on 0.9.1 with zod 4 (92.5 / 83.6 / 94.3 / 95.0).
    // Vitest 4 counts statements, branches and functions from the source's syntax tree, so
    // the same tests read differently than on vitest 2 (94.7 / 86.5 / 97.3 / 94.7).
    coverage: {
      provider: "v8",
      include: ["src/**"],
      reporter: ["text-summary", "html"],
      thresholds: { statements: 91.5, branches: 82.5, functions: 93, lines: 94 },
    },
  },
});
