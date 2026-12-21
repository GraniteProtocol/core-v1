/// <reference types="vitest" />

import { existsSync } from "node:fs";
import { defineConfig } from "vite";
import { resolve } from "node:path";
import { vitestSetupFilePath } from "@stacks/clarinet-sdk/vitest";

// Suite for STX as the market token through the stx-sip010 facade. The Clarinet project it
// loads is generated into tests-stx-market/.project by tests-stx-market/generate.ts; run it via
// `npm run test:stx-market` or `node tests-stx-market/generate.ts` first.
const manifestPath = resolve(
  process.env.STX_MARKET_PROJECT ??
    resolve(process.cwd(), "tests-stx-market/.project/Clarinet.toml"),
);
if (!existsSync(manifestPath)) {
  throw new Error(
    `STX-market manifest missing at ${manifestPath}; run "npm run test:stx-market" or "node tests-stx-market/generate.ts" first`,
  );
}

export default defineConfig({
  test: {
    include: ["./tests-stx-market/*.test.ts"],
    exclude: ["**/node_modules/**", "**/.project/**"],
    environment: "clarinet",
    setupFiles: [vitestSetupFilePath],
    testTimeout: 30000,
    environmentOptions: {
      clarinet: {
        manifestPath,
        initBeforeEach: true,
      },
    },
  },
});
