import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";

const repoRoot = resolve(__dirname, "../..");

export default defineConfig(({ mode }) => {
  // One .env at the repo root for every app; only VITE_* reaches the browser bundle.
  const env = loadEnv(mode, repoRoot, "");
  const apiTarget = `http://${env.API_HOST || "127.0.0.1"}:${env.API_PORT || "4000"}`;
  return {
    envDir: repoRoot,
    // A second dev server (e.g. the E2E stack next to `pnpm dev`) needs its own dependency cache, or both
    // optimizers race on node_modules/.vite.
    ...(process.env["VITE_CACHE_DIR"] ? { cacheDir: process.env["VITE_CACHE_DIR"] } : {}),
    plugins: [react(), tailwindcss()],
    server: {
      host: "127.0.0.1",
      port: 5173,
      strictPort: true,
      proxy: { "/api": apiTarget, "/docs": apiTarget, "/ws": { target: apiTarget.replace(/^http/, "ws"), ws: true } },
    },
    test: { environment: "jsdom", globals: false, setupFiles: ["./src/test/setup.ts"] },
  };
});
