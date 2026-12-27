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

test("manifest/build: all three artifacts admit only exact standalone exam paths and their queries", () => {
    const { supportedPage, validSender, PORT_NAME } = require("../.test-build/sources.cjs")
    const origin = "https://www.icourse163.org"
    const lists = ["chromium", "firefox"].map(
        (target) => JSON.parse(readFileSync("dist/" + target + "/manifest.json", "utf8")).content_scripts[0].matches
    )
    const source = readFileSync("dist/userscript/ginsmooc.user.js", "utf8")
    lists.push([...source.matchAll(/^\/\/ @match\s+(.+)$/gm)].map((m) => m[1].trim()))
    function allowed(path, expected) {
        const url = origin + path
        for (const matches of lists) {
            const withoutHash = url.split("#")[0]
            assert.equal(
                matches.some((pattern) =>
                    pattern.endsWith("*") ? withoutHash.startsWith(pattern.slice(0, -1)) : pattern === withoutHash
                ),
                expected,
                path
            )
        }
        assert.equal(supportedPage(url), expected, path)
        const sender = { url, id: "test", tab: { id: 1 }, frameId: 0 }
        assert.equal(validSender({ name: PORT_NAME, sender }, "test"), expected, path)
        assert.equal(validSender({ name: PORT_NAME, sender: { ...sender, frameId: 1 } }, "test"), false)
    }
    for (const base of ["/newExam", "/mooc/main/newExam"]) {
        for (const suffix of ["", ".html", "?aid=12&eid=34#quiz", ".html#pane", ".html?aid=1"])
            allowed(base + suffix, true)
        for (const suffix of ["Agreement", ".htmlx", "/nested", ".php", "s"]) allowed(base + suffix, false)
        for (const host of [
            "http://www.icourse163.org",
            origin + ":444",
            origin + ".invalid",
            "https://x@www.icourse163.org"
        ])
            assert.equal(supportedPage(host + base), false)
    }
    allowed("/mooc/main/other", false)
})
