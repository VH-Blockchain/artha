import { defineConfig } from "@playwright/test";
import { URLS } from "./src/stack.ts";

/**
 * P7.1 E2E: one serial scenario against the real stack on the local DEX fixture chain (src/stack.ts).
 * Locally `E2E_CHANNEL=chrome` uses an installed Chrome instead of Playwright's Chromium.
 */
export default defineConfig({
  testDir: "tests",
  globalSetup: "./src/global-setup.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 240_000,
  expect: { timeout: 30_000 },
  reporter: process.env["CI"] ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: URLS.web,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
    ...(process.env["E2E_CHANNEL"] ? { channel: process.env["E2E_CHANNEL"] } : {}),
  },
});
