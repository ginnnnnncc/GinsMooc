import process from "node:process"
import { build } from "vite"
import { readdir } from "node:fs/promises"
import { spawnSync } from "node:child_process"
import { resolve, dirname } from "node:path"
import { fileURLToPath } from "node:url"
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
process.chdir(root)
await build({
    configFile: false,
    root,
    build: {
        outDir: ".test-build",
        emptyOutDir: true,
        target: "es2020",
        minify: false,
        lib: { entry: "tests/source-exports.ts", formats: ["cjs"], fileName: () => "sources.cjs" }
    }
})
const tests = (await readdir(resolve(root, "tests")))
    .filter((file) => file.endsWith(".test.cjs"))
    .sort()
    .map((file) => `tests/${file}`)
const result = spawnSync(process.execPath, ["--test", ...tests], { cwd: root, stdio: "inherit" })
if (result.error) throw result.error
process.exitCode = result.status ?? 1
