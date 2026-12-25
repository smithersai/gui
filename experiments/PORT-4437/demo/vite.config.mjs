import { defineConfig } from "vite";

export default defineConfig({
  root: import.meta.dirname,
  base: "./",
  publicDir: "../fixtures",
  esbuild: { jsx: "automatic" },
  worker: { format: "es" },
  build: { target: "esnext", outDir: "../dist", emptyOutDir: false, copyPublicDir: false },
});
