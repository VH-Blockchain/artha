import { defineConfig } from "vitest/config";

// Unit tests only; tests/*.spec.ts are Playwright (pnpm test:e2e).
export default defineConfig({ test: { include: ["src/**/*.test.ts"] } });
