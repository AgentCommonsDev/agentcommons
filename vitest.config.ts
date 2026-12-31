import { defineConfig } from "vitest/config";
import { bundleOpencodePlugin } from "./packages/hook/opencode-plugin-bundle.js";
import { BalancedSequencer } from "./vitest.sequencer.js";

export default defineConfig({
  define: {
    AGENTCOMMONS_OPENCODE_PLUGIN: JSON.stringify(bundleOpencodePlugin()),
  },
  test: {
    include: [
      "packages/**/*.test.ts",
      "apps/**/*.test.ts",
      "infra/**/*.test.ts",
      "e2e/**/*.test.ts",
    ],
    exclude: ["**/node_modules/**", "**/dist/**"],
    setupFiles: ["./vitest.setup.ts"],
    // Catches a hang only: on a machine under load a passing test can take most of this.
    testTimeout: 60_000,
    hookTimeout: 120_000,
    maxWorkers: 4,
    sequence: { sequencer: BalancedSequencer },
    restoreMocks: true,
    clearMocks: true,
  },
});
