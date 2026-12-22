import { resolve } from "node:path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

const service = process.env.SANDBOX_URL ?? "http://127.0.0.1:3090"

// The finished page goes into the service and into the repository, so running the service needs no build.
export default defineConfig({
  base: "/page/",
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { "@": resolve(import.meta.dirname, "./src") },
    // The protocol's files are the service's own (../src/envd/gen); they must use the page's copy of the library.
    dedupe: ["@bufbuild/protobuf"],
  },
  build: {
    outDir: resolve(import.meta.dirname, "../src/page"),
    emptyOutDir: true,
    assetsInlineLimit: 0,
    license: { fileName: "licenses.md" },
    chunkSizeWarningLimit: 1500,
    rolldownOptions: {
      output: {
        entryFileNames: "page.js",
        chunkFileNames: "[name].js",
        assetFileNames: "[name][extname]",
      },
    },
  },
  server: {
    // The service compares Host with Origin before it lets the page change anything.
    proxy: { "/v1": { target: service, changeOrigin: false, ws: true } },
  },
})
