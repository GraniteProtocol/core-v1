/// <reference types="vitest" />

import { existsSync } from "node:fs";
import { defineConfig } from "vite";
import { resolve } from "node:path";
import { vitestSetupFilePath } from "@stacks/clarinet-sdk/vitest";

// Suite for STX as the market token through the stx-sip010 facade. The Clarinet project it
// loads is generated into tests-stx-market/.project by tests-stx-market/generate.ts; run it via
// `npm run test:stx-market` or `node tests-stx-market/generate.ts` first. With
// STX_MARKET_STATE_V2=1 it loads the generated .project-v2 (state-v2 source published as
// .state-v1) and runs the state-v2 fix pinning tests instead of the state-v1 reproductions.
const stateV2 = process.env.STX_MARKET_STATE_V2 === "1";
const manifestPath = resolve(
  process.env.STX_MARKET_PROJECT ??
    resolve(
      process.cwd(),
      stateV2 ? "tests-stx-market/.project-v2/Clarinet.toml" : "tests-stx-market/.project/Clarinet.toml",
    ),
);
if (!existsSync(manifestPath)) {
  throw new Error(
    `STX-market manifest missing at ${manifestPath}; run "npm run test:stx-market" or "node tests-stx-market/generate.ts" first`,
  );
}

export default defineConfig({
  test: {
    include: ["./tests-stx-market/*.test.ts"],
    exclude: [
      "**/node_modules/**",
      "**/.project/**",
      "**/.project-v2/**",
      "**/.project-devnet/**",
      ...(stateV2
        ? [
            "**/tests-stx-market/state-v1-candidates.test.ts",
            "**/tests-stx-market/state-v1-sweep.test.ts",
            "**/tests-stx-market/state-v1-round2.test.ts",
          ]
        : ["**/tests-stx-market/state-v2-fixes.test.ts"]),
    ],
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
