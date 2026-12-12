import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { mockApi } from "./dev-server.js";

const target = process.env.DIFF_TOOL_API_URL;

export default defineConfig({
  base: "./",
  plugins: [
    react(),
    {
      name: "diff-tool-mock-api",
      configureServer(server) {
        if (!target) server.middlewares.use(mockApi);
      },
    },
  ],
  server: {
    proxy: target ? { "/api": { target, changeOrigin: true } } : undefined,
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
