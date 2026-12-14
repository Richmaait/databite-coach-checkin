import { defineConfig } from "vitest/config";

// Server-side tests only. Kept separate from vite.config.ts so the client
// build settings are never loaded by the test runner.
export default defineConfig({
  test: {
    environment: "node",
    include: ["server/**/*.test.ts", "shared/**/*.test.ts"],
    testTimeout: 20000,
  },
});
