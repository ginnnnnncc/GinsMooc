import { readFileSync } from "node:fs"
import { manifestFor } from "./manifest.mjs"

export function userscriptBanner() {
    const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
    const manifest = manifestFor("chromium")
    const matches = manifest.content_scripts[0].matches.map((pattern) => `// @match        ${pattern}`).join("\n")
    return [
        "// ==UserScript==",
        "// @name         GinsMooc",
        "// @namespace    https://github.com/ginnnnnncc/GinsMooc",
        `// @version      ${version}`,
        `// @description  ${manifest.description}`,
        "// @author       ginnnnnncc",
        `// @homepageURL  ${manifest.homepage_url}`,
        matches,
        "// @run-at       document-end",
        "// @noframes",
        "// @grant        GM_xmlhttpRequest",
        "// @grant        GM_addStyle",
        "// @connect      ginnnnnn.top",
        "// ==/UserScript==",
        ""
    ].join("\n")
}
