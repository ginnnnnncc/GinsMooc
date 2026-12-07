/* eslint-env node, es2021 */
const test = require("node:test")
const assert = require("node:assert/strict")
const { readFileSync, existsSync } = require("node:fs")
const { Script } = require("node:vm")
const { VERSION } = require("../.test-build/sources.cjs")

test("manifest/build: Firefox and Chromium fixed IIFE paths, minimal permission/CSP differences", async () => {
    const { manifestFor } = await import("../scripts/manifest.mjs")
    const firefox = JSON.parse(readFileSync("dist/firefox/manifest.json", "utf8"))
    assert.deepEqual(firefox, manifestFor("firefox"))
    assert.equal(firefox.version, VERSION)
    assert.deepEqual(firefox.background, { scripts: ["background.js"] })
    assert.deepEqual(manifestFor("chromium").background, { service_worker: "background.js" })
    assert.equal(manifestFor("chromium").browser_specific_settings, undefined)
    assert.deepEqual(firefox.host_permissions, ["https://ginnnnnn.top/*"])
    for (const key of ["permissions", "content_security_policy", "web_accessible_resources"])
        assert.equal(firefox[key], undefined)
    assert.equal(firefox.content_scripts[0].world, undefined)
    const gecko = firefox.browser_specific_settings.gecko
    assert.equal(gecko.id, "ginsmooc-firefox-port@local.invalid")
    assert.equal(gecko.strict_min_version, "140.0")
    assert.deepEqual(gecko.data_collection_permissions.required, [
        "websiteContent",
        "browsingActivity",
        "websiteActivity"
    ])
    for (const file of [
        ...firefox.content_scripts[0].js,
        ...firefox.content_scripts[0].css,
        ...firefox.background.scripts,
        ...Object.values(firefox.icons)
    ])
        assert.equal(existsSync(`dist/firefox/${file}`), true)
    for (const file of ["content-scripts/main.js", "background.js"]) {
        const source = readFileSync(`dist/firefox/${file}`, "utf8")
        assert.doesNotThrow(() => new Script(source))
        assert.equal(
            /modulepreload|\beval\s*\(|\bimport\s*\(|innerHTML|wrappedJSObject|unsafeWindow/.test(source),
            false
        )
    }
})
