import process from "node:process"
import { Buffer } from "node:buffer"
import { readFile, readdir, mkdir, writeFile } from "node:fs/promises"
import { resolve, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { deflateRawSync } from "node:zlib"
import { createHash } from "node:crypto"
import { manifestFor } from "./manifest.mjs"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const target = process.argv[2] || "firefox"
if (!["firefox", "chromium"].includes(target)) throw new Error("Unknown target")
const dist = resolve(root, "dist", target)
async function files(path, prefix = "") {
    const output = []
    for (const entry of await readdir(path, { withFileTypes: true })) {
        const name = prefix + entry.name
        if (entry.isDirectory()) output.push(...(await files(resolve(path, entry.name), name + "/")))
        else if (entry.isFile()) output.push(name)
        else throw new Error("Unsupported packaging entry")
    }
    return output.sort()
}
function crc32(bytes) {
    let crc = 0xffffffff
    for (const byte of bytes) {
        crc ^= byte
        for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
    return (crc ^ 0xffffffff) >>> 0
}
const manifest = manifestFor(target)
const actual = JSON.parse(await readFile(resolve(dist, "manifest.json"), "utf8"))
if (JSON.stringify(actual) !== JSON.stringify(manifest)) throw new Error("Rebuild before packaging")
const locals = [],
    central = []
let offset = 0
for (const path of await files(dist)) {
    const name = Buffer.from(path),
        data = await readFile(resolve(dist, path)),
        compressed = deflateRawSync(data, { level: 9 }),
        crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(8, 8)
    local.writeUInt16LE(33, 12) // Fixed DOS date 1980-01-01, time 00:00:00.
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    locals.push(local, name, compressed)
    const header = Buffer.alloc(46)
    header.writeUInt32LE(0x02014b50, 0)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(20, 6)
    header.writeUInt16LE(8, 10)
    header.writeUInt16LE(33, 14)
    header.writeUInt32LE(crc, 16)
    header.writeUInt32LE(compressed.length, 20)
    header.writeUInt32LE(data.length, 24)
    header.writeUInt16LE(name.length, 28)
    header.writeUInt32LE(offset, 42)
    central.push(header, name)
    offset += local.length + name.length + compressed.length
}
const directory = Buffer.concat(central),
    end = Buffer.alloc(22)
end.writeUInt32LE(0x06054b50, 0)
end.writeUInt16LE(central.length / 2, 8)
end.writeUInt16LE(central.length / 2, 10)
end.writeUInt32LE(directory.length, 12)
end.writeUInt32LE(offset, 16)
const archive = Buffer.concat([...locals, directory, end])
await mkdir(resolve(root, "artifacts"), { recursive: true })
for (const extension of target === "firefox" ? ["zip", "xpi"] : ["zip"]) {
    const path = resolve(root, "artifacts", `ginsmooc-${target}-${manifest.version}.${extension}`)
    await writeFile(path, archive)
    console.log(
        `${path}\nSHA256 ${createHash("sha256").update(archive).digest("hex")} (${archive.length} bytes, UNSIGNED)`
    )
}
