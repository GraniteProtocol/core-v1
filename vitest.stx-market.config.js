/// <reference types="vitest" />

import { defineConfig } from "vite";
import { resolve } from "node:path";
import { vitestSetupFilePath } from "@stacks/clarinet-sdk/vitest";

// Suite for STX as the market token through the stx-sip010 facade. The Clarinet project it
// loads is generated into tests-stx-market/.project by tests-stx-market/global-setup.ts.
export default defineConfig({
  test: {
    include: ["./tests-stx-market/*.test.ts"],
    exclude: ["**/node_modules/**", "**/.project/**"],
    environment: "clarinet",
    setupFiles: [vitestSetupFilePath],
    testTimeout: 30000,
    environmentOptions: {
      clarinet: {
        manifestPath: resolve(
          process.env.STX_MARKET_PROJECT ??
            resolve(process.cwd(), "tests-stx-market/.project/Clarinet.toml"),
        ),
        initBeforeEach: true,
      },
    },
  },
});
