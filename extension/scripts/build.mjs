import process from "node:process"
import config from "../vite.config.ts"
import { build } from "vite"
import { cp, mkdir, writeFile } from "node:fs/promises"
import { resolve, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { manifestFor } from "./manifest.mjs"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
process.chdir(root)
const target = process.argv[2] || "chromium"
if (!["firefox", "chromium"].includes(target)) throw new Error("Unknown target")
const outDir = resolve(root, "dist", target)
await build({ ...config, configFile: false, root, build: { ...config.build, outDir } })
await build({
    configFile: false,
    root,
    build: {
        outDir,
        emptyOutDir: false,
        target: "es2020",
        lib: {
            entry: "src/background.ts",
            name: "GinsMoocBackground",
            formats: ["iife"],
            fileName: () => "background.js"
        },
        rollupOptions: { output: { inlineDynamicImports: true } }
    }
})
await mkdir(resolve(outDir, "content-scripts"), { recursive: true })
await cp(resolve(root, "src/content.css"), resolve(outDir, "content-scripts/main.css"))
await cp(resolve(root, "release/icons"), resolve(outDir, "icons"), { recursive: true })
await writeFile(resolve(outDir, "manifest.json"), JSON.stringify(manifestFor(target), null, 2) + "\n")
console.log(`Built ${target}: ${outDir}`)
