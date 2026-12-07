import { defineConfig } from "vite"

// A classic isolated-world entry, not an HTML/modulepreload application.
export default defineConfig({
    build: {
        outDir: "dist/firefox",
        emptyOutDir: true,
        lib: {
            entry: "src/main.ts",
            name: "GinsMoocContent",
            formats: ["iife"],
            fileName: () => "content-scripts/main.js"
        },
        rollupOptions: { output: { inlineDynamicImports: true } },
        target: "es2020"
    }
})
