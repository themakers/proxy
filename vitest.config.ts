import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        plugins: [cloudflareTest({ wrangler: { configPath: "./test/worker/wrangler.jsonc" } })],
        test: { name: "worker", include: ["test/worker/**/*.test.ts"] },
      },
      {
        test: { name: "client", include: ["test/client/**/*.test.ts"], environment: "node" },
      },
      {
        // run by test/integration/run.mjs against `wrangler dev`
        test: { name: "integration", include: ["test/integration/**/*.test.ts"], environment: "node" },
      },
    ],
  },
});
