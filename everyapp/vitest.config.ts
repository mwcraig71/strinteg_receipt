import { defineConfig } from "vitest/config";

// Not vite.config.ts: its Cloudflare plugin is for the app.
export default defineConfig({
  test: { include: ["src/**/*.test.ts"] },
});
