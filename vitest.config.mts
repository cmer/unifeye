import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";
import { testWorkers } from "./scripts/test-workers";

// CI owns the whole runner. Locally, several agent worktrees often share one machine, so the
// worker pool is sized by scripts/test-workers.ts.
export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  test: { environment: "node", include: ["tests/**/*.test.ts"], testTimeout: 20000, maxWorkers: testWorkers() },
});
