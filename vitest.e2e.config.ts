import { defineConfig } from "vitest/config";

// The real end-to-end test (`npm run e2e`): a real Tuwunel, real tmux, real agentd. Not part of `npx vitest run`.
export default defineConfig({
  test: { include: ["e2e/**/*.e2e.ts"], testTimeout: 60_000, hookTimeout: 120_000, fileParallelism: false, execArgv: ["--disable-warning=ExperimentalWarning"] },
});
