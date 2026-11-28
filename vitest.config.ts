import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { include: ["test/**/*.test.ts"], testTimeout: 5000, execArgv: ["--disable-warning=ExperimentalWarning"] },
});
