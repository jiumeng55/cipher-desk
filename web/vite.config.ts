import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  base: "./",
  plugins: [react()],
  build: {
    target: "esnext",
    chunkSizeWarningLimit: 4000,
  },
  esbuild: {
    target: "esnext",
  },
  optimizeDeps: {
    esbuildOptions: { target: "esnext" },
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
  },
});
