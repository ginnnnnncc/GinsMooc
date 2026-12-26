/* eslint-env node, es2021 */
const test = require("node:test")
const assert = require("node:assert/strict")
const { parseHTML } = require("linkedom")
const {
    autoEvaluate,
    batchEvaluate,
    setHomeworkAnswer,
    setQuizAnswer,
    appendSafeHtml,
    MAX_SANITIZED_VISITS,
    sanitizeImageUrl,
    sanitizeLinkUrl,
    MAX_HTML_INPUT_LENGTH,
    MAX_SANITIZED_NODES,
    TRUNCATION_NOTICE,
    csrfFromCookie,
    waitFor,
    sleep
} = require("../.test-build/sources.cjs")
const { AbortController } = globalThis
function syntheticDocument(t, html) {
    const { document, window } = parseHTML(`<html><body>${html}</body></html>`)
    const previous = {
        document: globalThis.document,
        Event: globalThis.Event,
        DOMParser: globalThis.DOMParser,
        location: globalThis.location
    }
    globalThis.document = document
    globalThis.Event = window.Event
    globalThis.DOMParser = window.DOMParser
    globalThis.location = { href: "https://www.icourse163.org/learn/fixture#/hw?id=1" }
    t.after(() => {
        globalThis.document = previous.document
        globalThis.Event = previous.Event
        globalThis.DOMParser = previous.DOMParser
        globalThis.location = previous.location
    })
    return document
}
const evaluation =
    '<div class="u-questionItem u-analysisQuestion analysisMode"><div class="s"><div><input type="radio"></div></div><textarea></textarea></div>'
const actions =
    '<div class="u-homework-evaAction"><div class="bottombtnwrap"><button class="j-submitbtn"></button></div><div class="xlinfo" hidden><button class="j-gotonext"></button></div></div>'

function installRadioActivation(document) {
    const radio = document.querySelector('input[type="radio"]')
    radio.onclick = () => {
        radio.checked = true
    }
}

test("mooc: synthetic one-click evaluation dispatches form events without submitting", (t) => {
    const document = syntheticDocument(t, evaluation)
    installRadioActivation(document)
    let inputEvents = 0
    document.querySelector("textarea").addEventListener("input", () => inputEvents++)
    autoEvaluate()
    assert.equal(document.querySelector("input").checked, true)
    assert.equal(document.querySelector("textarea").value, "666")
    assert.equal(inputEvents, 1)
})
test("mooc: synthetic batch click spy verifies explicit submission, bounded completion and no extra next", async (t) => {
    const document = syntheticDocument(t, evaluation + actions)
    installRadioActivation(document)
    t.mock.timers.enable({ apis: ["setTimeout"] })
    let submits = 0,
        nexts = 0
    document.querySelector(".j-submitbtn").onclick = () => {
        submits++
        document.querySelector(".xlinfo").removeAttribute("hidden")
    }
    document.querySelector(".j-gotonext").onclick = () => nexts++
    const progress = []
    const pending = batchEvaluate(1, (finished, total) => progress.push([finished, total]))
    await Promise.resolve()
    t.mock.timers.tick(1001)
    await pending
    assert.equal(submits, 1)
    assert.equal(nexts, 0)
    assert.deepEqual(progress, [[1, 1]])
    await assert.rejects(
        batchEvaluate(6, () => {}),
        /数量/
    )
})
test("mooc: batch waits for the next form and completes when no further review is available", async (t) => {
    const document = syntheticDocument(t, `<main>${evaluation}${actions}</main>`)
    const main = document.querySelector("main")
    const submissions = []
    const progress = []
    function bindReview(number) {
        installRadioActivation(document)
        const comment = main.querySelector("textarea")
        const info = main.querySelector(".xlinfo")
        const submit = main.querySelector(".j-submitbtn")
        submit.setAttribute("disabled", "")
        comment.addEventListener("input", () => submit.removeAttribute("disabled"))
        submit.onclick = () => {
            submissions.push([number, comment.value])
            info.removeAttribute("hidden")
        }
        const next = info.querySelector(".j-gotonext")
        if (number === 2) next.remove()
        else
            next.onclick = () => {
                info.setAttribute("hidden", "")
                setTimeout(() => {
                    main.innerHTML = evaluation + actions
                    bindReview(2)
                }, 30)
            }
    }
    bindReview(1)
    assert.equal(await batchEvaluate(5, (finished, total) => progress.push([finished, total])), 2)
    assert.deepEqual(submissions, [
        [1, "666"],
        [2, "666"]
    ])
    assert.deepEqual(progress, [
        [1, 5],
        [2, 5]
    ])
})

test("mooc: batch stops before submitting when the page changes during prefill", async (t) => {
    const document = syntheticDocument(t, evaluation + actions)
    installRadioActivation(document)
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const submit = document.querySelector(".j-submitbtn")
    submit.onclick = () => assert.fail("Must not submit after navigating")
    const pending = batchEvaluate(5, () => {})
    await Promise.resolve()
    globalThis.location.href += "&other=1"
    t.mock.timers.tick(1001)
    await assert.rejects(pending, /切换/)
})
test("mooc: untrusted homework strips active payloads and renders MOOC formula images safely and idempotently", (t) => {
    const document = syntheticDocument(t, '<div class="f-richEditorText j-richTxt f-fl"></div>')
    const malicious =
        '<svg onload=evil()><a href="javascript:evil()">evil</a></svg>' +
        '<script>evil()</script><iframe src="https://evil.invalid"></iframe>' +
        '<form><input id="op_x_99abcdefghijklm"><button id="GinsMooc-answer">fake</button></form>' +
        '<p id="GinsMooc" class="j-prepare j-submitbtn" data-gin-result style="position:fixed" onclick="evil()">' +
        '<img src="https://img-ph-mirror.nosdn.127.net/Cxptzw7EDhgtW7Behc5l5g==/6619315085909904726.png" width="459" height="96" onerror="evil()" srcset="https://evil.invalid/pixel 1x" style="width:9999px" />' +
        '<img src="https://evil.invalid/pixel" onerror="evil()" />' +
        '<img src="https://www.icourse163.org/logout" />' +
        "H<sub>2</sub>O &amp; x<sup>2</sup>" +
        '<a href="javascript:evil()">badlink</a>' +
        '<a href="https://example.com/doc" onclick="evil()">goodlink</a>' +
        "</p>"
    setHomeworkAnswer({ 0: { answer: malicious } })
    setHomeworkAnswer({ 0: { answer: malicious } })
    assert.equal(document.querySelector("svg, script, iframe, form, input, button"), null)
    assert.equal(document.querySelectorAll("[data-gin-result]").length, 1)
    const result = document.querySelector("[data-gin-result]")
    const imgs = result.querySelectorAll("img")
    assert.equal(imgs.length, 1)
    assert.equal(
        imgs[0].getAttribute("src"),
        "https://img-ph-mirror.nosdn.127.net/Cxptzw7EDhgtW7Behc5l5g==/6619315085909904726.png"
    )
    assert.equal(imgs[0].getAttribute("width"), "459")
    assert.equal(imgs[0].getAttribute("height"), "96")
    assert.equal(imgs[0].getAttribute("referrerpolicy"), "no-referrer")
    assert.equal(imgs[0].getAttribute("onerror"), null)
    assert.equal(imgs[0].getAttribute("style"), null)
    assert.equal(imgs[0].getAttribute("srcset"), null)
    const p = result.querySelector("p")
    assert.equal(p.hasAttribute("id"), false)
    assert.equal(p.hasAttribute("class"), false)
    assert.equal(p.hasAttribute("style"), false)
    assert.equal(p.hasAttribute("onclick"), false)
    assert.equal(p.attributes.length, 0)
    assert.equal(result.querySelector("sub").textContent, "2")
    assert.equal(result.querySelector("sup").textContent, "2")
    const links = result.querySelectorAll("a")
    assert.equal(links.length, 1)
    assert.equal(links[0].getAttribute("href"), "https://example.com/doc")
    assert.equal(links[0].getAttribute("target"), "_blank")
    assert.equal(links[0].getAttribute("rel"), "noopener noreferrer")
    assert.equal(links[0].getAttribute("onclick"), null)
    assert.equal(result.textContent.includes("badlink"), true)
    assert.equal(result.textContent.includes("evil()"), false)
})
test("safeHtml: enforces image host allowlist, HTTPS upgrade, raster data URIs, plain math inequalities and recursion bounds", (t) => {
    const document = syntheticDocument(
        t,
        '<div class="m-FillBlank examMode u-questionItem"><div class="j-richTxt">q1</div></div>'
    )
    // Allowed image URLs
    assert.equal(
        sanitizeImageUrl("http://edu-image.nosdn.127.net/test.png"),
        "https://edu-image.nosdn.127.net/test.png"
    )
    assert.equal(sanitizeImageUrl("//mc.stu.126.net/a/b.jpg"), "https://mc.stu.126.net/a/b.jpg")
    assert.equal(sanitizeImageUrl("https://nos.netease.com/x.png"), "https://nos.netease.com/x.png")
    assert.equal(
        sanitizeImageUrl("https://latex.codecogs.com/gif.latex?x^2"),
        "https://latex.codecogs.com/gif.latex?x^2"
    )
    assert.equal(sanitizeImageUrl("data:image/png;base64,iVBORw0KGgo="), "data:image/png;base64,iVBORw0KGgo=")
    assert.equal(sanitizeImageUrl("data:image/png;base64,iVBOR\nw0KGgo="), "data:image/png;base64,iVBORw0KGgo=")
    assert.equal(
        sanitizeImageUrl(" https://img-ph-mirror.nosdn.127.net/a.png "),
        "https://img-ph-mirror.nosdn.127.net/a.png"
    )
    // Rejected image URLs
    assert.equal(sanitizeImageUrl("https://evil.invalid/pixel.png"), null)
    assert.equal(sanitizeImageUrl("https://evil127.net/pixel.png"), null)
    assert.equal(sanitizeImageUrl("https://img.127.net.evil.com/pixel.png"), null)
    assert.equal(sanitizeImageUrl("https://img-ph-mirror.nosdn.127.net./a.png"), null)
    assert.equal(sanitizeImageUrl("https://www.icourse163.org/logout"), null)
    assert.equal(sanitizeImageUrl("/relative/logout"), null)
    assert.equal(sanitizeImageUrl("https://user:pass@edu-image.nosdn.127.net/a.png"), null)
    assert.equal(sanitizeImageUrl("https://edu-image.nosdn.127.net:8443/a.png"), null)
    assert.equal(sanitizeImageUrl("https://edu-image.nosdn.127.net:443/a.png"), null)
    assert.equal(sanitizeImageUrl("http://edu-image.nosdn.127.net:80/a.png"), null)
    assert.equal(sanitizeImageUrl("https://edu-image.nosdn.127.net:0443/a.png"), null)
    assert.equal(sanitizeImageUrl("https://edu-image.nosdn.127.net:/a.png"), null)
    assert.equal(sanitizeImageUrl("https:/img.127.net:443/a?from=https://example.org/"), null)
    assert.equal(sanitizeImageUrl("data:image/svg+xml;base64,PHN2Zy8+"), null)
    assert.equal(sanitizeImageUrl("javascript:alert(1)"), null)
    for (const url of [
        "https://img.127.net:443/",
        "//img.127.net:443/",
        "https:///img.127.net/",
        "https://img.127.net\\@evil.invalid/",
        "https://img.127.net/\tx",
        "https://img.127.net/\n",
        "https://@img.127.net/",
        "https://.127.net/x",
        "data:image/png;base64," + "A".repeat(200 * 1024)
    ])
        assert.equal(sanitizeImageUrl(url), null, url.slice(0, 60))
    // Link URL validation
    assert.equal(sanitizeLinkUrl("https://github.com/ginnnnnncc/GinsMooc"), "https://github.com/ginnnnnncc/GinsMooc")
    assert.equal(sanitizeLinkUrl(" https://github.com/ginnnnnncc/GinsMooc "), "https://github.com/ginnnnnncc/GinsMooc")
    assert.equal(sanitizeLinkUrl("javascript:alert(1)"), null)
    assert.equal(sanitizeLinkUrl("java\tscript:alert(1)"), null)
    assert.equal(sanitizeLinkUrl("/relative/path"), null)
    assert.equal(sanitizeLinkUrl("https://user:pass@example.com/"), null)

    // Plain-text inequality and split fill-in-the-blank answers survive intact
    const questionNode = document.querySelector(".m-FillBlank")
    const titleNode = questionNode.querySelector(".j-richTxt")
    titleNode.innerText = "q1"
    setQuizAnswer([], {
        q1: {
            title: "<p>公式 <img src='//edu-image.nosdn.127.net/f.png' width='80' height='20'></p>",
            stdAnswer: "1<x<2##%_YZPRLFH_%##x<sup>2</sup>"
        }
    })
    const results = questionNode.querySelectorAll("[data-gin-result]")
    assert.equal(results.length, 2)
    assert.equal(titleNode.querySelectorAll("[data-gin-result]").length, 0)
    assert.equal(results[0].querySelector("img").getAttribute("src"), "https://edu-image.nosdn.127.net/f.png")
    assert.equal(results[1].textContent, "1<x<2 / x2")
    assert.equal(results[1].querySelector("sup").textContent, "2")

    // Recursion depth and total node caps bound hostile inputs
    const deepHost = document.createElement("div")
    deepHost.className = "f-richEditorText j-richTxt f-fl"
    document.body.append(deepHost)
    setHomeworkAnswer({
        0: { answer: "<div>".repeat(60) + "too-deep" + "</div>".repeat(60) + "<span>a</span>".repeat(2500) }
    })
    const bounded = deepHost.querySelector("[data-gin-result]")
    assert.equal(bounded.textContent.includes("too-deep"), false)
    assert.equal(bounded.querySelectorAll("span").length < 2000, true)
    assert.equal(bounded.textContent.includes(TRUNCATION_NOTICE), true)
})
test("safeHtml: images set referrer policy before src and copy only bounded dimensions and plain alt", (t) => {
    const document = syntheticDocument(t, "")
    const result = document.createElement("div")
    const create = document.createElement.bind(document)
    let checked = 0
    t.mock.method(document, "createElement", (tag) => {
        const element = create(tag)
        if (tag === "img") {
            const set = element.setAttribute.bind(element)
            element.setAttribute = (name, value) => {
                if (name === "src") {
                    assert.equal(element.getAttribute("referrerpolicy"), "no-referrer")
                    checked++
                }
                set(name, value)
            }
        }
        return element
    })
    appendSafeHtml(
        result,
        '<img src="//img.127.net/a" alt="&lt;b&gt;" width="1" height="4096"><img src="//img.126.net/b" width="4097" height="0" srcset="https://evil.invalid" data-gin-result>',
        "rich"
    )
    assert.equal(checked, 2)
    const [first, second] = result.querySelectorAll("img")
    assert.equal(first.getAttribute("alt"), "<b>")
    assert.equal(first.getAttribute("width"), "1")
    assert.equal(first.getAttribute("height"), "4096")
    assert.deepEqual(Array.from(second.attributes, (attr) => attr.name).sort(), ["alt", "referrerpolicy", "src"])
})
test("safeHtml: mixed fields preserve bare comparisons and parse each rich answer independently", (t) => {
    const document = syntheticDocument(t, "")
    const samples = [
        "1<x<2, y>3",
        "1<a and b>2",
        "0<dt && dt>1",
        "0<dt and t>1",
        "0<dt 且 t>1",
        "0<dt/2，y>1",
        "0<dt/t>1",
        "0<base and height>0",
        "0<input and output>0",
        "0<source and target>0",
        "0<base/height>1",
        "0<input/output>1",
        "0<a && b!=0 && c>1",
        "0<a && b != 0 && c>1",
        "0<a 且 b=2 且 c>1",
        "0<dt/2，t=1，y>3",
        "0<dt && t!=0 && t>1",
        "0<base and height=2 and width>0",
        "0<a b=2>1",
        "0<dt t=1>3",
        "0<a AND b='x' AND c>1",
        '0<a and b="x" and c>1',
        "0<base and height='2' and width>0",
        "0<dt OR unit='s' OR t>1",
        "SELECT * FROM t WHERE 0<a AND status='ok' AND c>1"
    ]
    for (const field of ["stdAnswer", "notice"]) {
        for (const sample of samples) {
            const result = document.createElement("div")
            appendSafeHtml(result, sample, field)
            assert.equal(result.textContent, sample)
            assert.equal(result.firstElementChild, null)
        }
    }
    const result = document.createElement("div")
    appendSafeHtml(
        result,
        [...samples, "x<sup data-flag>2</sup>", "H<sub class>2</sub>O"].join("##%_YZPRLFH_%##"),
        "stdAnswer"
    )
    assert.equal(result.textContent, samples.join(" / ") + " / x2 / H2O")
    assert.equal(result.querySelector("sup").textContent, "2")
    assert.equal(result.querySelector("sub").textContent, "2")
})
test("safeHtml: editor fields and explicit markup use HTML semantics, including entities and table cells", (t) => {
    const document = syntheticDocument(t, '<div class="f-richEditorText j-richTxt f-fl"></div>')
    const hwHost = document.querySelector(".f-richEditorText")
    for (const field of ["rich", "stdAnswer", "notice"]) {
        const result = document.createElement("div")
        appendSafeHtml(
            result,
            "<pre><code>0&lt;a AND b='x' AND c&gt;1</code></pre><table><tr><td colspan=2 rowspan=100>&nbsp;&amp;</td></tr></table>",
            field
        )
        assert.equal(result.querySelector("pre code").textContent, "0<a AND b='x' AND c>1")
        const cell = result.querySelector("td")
        assert.equal(cell.textContent, "\u00a0&")
        assert.equal(cell.getAttribute("colspan"), "2")
        assert.equal(cell.hasAttribute("rowspan"), false)
    }
    // Raw '<' in an HTML field starts a tag. The same unescaped string in a plain segment is tested above.
    setHomeworkAnswer({ 0: { answer: "0<a AND b='x' AND c>1" } })
    assert.equal(hwHost.querySelector("[data-gin-result]").textContent, "01")
    // Malformed slash-attribute XSS and boolean-attribute script tags are still sanitized/dropped
    setHomeworkAnswer({
        0: { answer: "<script async>evil()</script><img/onerror=evil() src=https://evil.invalid/x><p>safe</p>" }
    })
    assert.equal(hwHost.querySelector("script, img"), null)
    assert.equal(hwHost.querySelector("[data-gin-result]").textContent, "safe")
})
test("safeHtml: large comparisons and unfinished comments stay bounded, oversized fields bypass parsing", (t) => {
    const document = syntheticDocument(t, "")
    const result = document.createElement("div")
    const repeated = "1<x".repeat(32000)
    const start = performance.now()
    appendSafeHtml(result, repeated, "notice")
    appendSafeHtml(result, "<!--".repeat(24000), "notice")
    assert.equal(result.textContent, repeated)
    assert.ok(performance.now() - start < 500)
    const parser = t.mock.method(globalThis.DOMParser.prototype, "parseFromString")
    const oversized = "<p>" + "x##%_YZPRLFH_%##".repeat(MAX_HTML_INPUT_LENGTH / 8)
    for (const field of ["rich", "stdAnswer", "notice"]) {
        result.replaceChildren()
        appendSafeHtml(result, oversized, field)
        assert.equal(result.firstElementChild, null)
        assert.equal(result.textContent, oversized.slice(0, 4096) + (field === "notice" ? "…" : TRUNCATION_NOTICE))
    }
    assert.equal(parser.mock.callCount(), 0)
})
test("safeHtml: split answers share visits, segments and output nodes including separators and ellipsis", (t) => {
    const document = syntheticDocument(
        t,
        '<div class="m-FillBlank examMode u-questionItem"><div class="j-richTxt">q1</div></div>'
    )
    const questionNode = document.querySelector(".m-FillBlank")
    const titleNode = questionNode.querySelector(".j-richTxt")
    titleNode.innerText = "q1"
    const sep = "##%_YZPRLFH_%##"
    setQuizAnswer([], { q1: { title: "q1", stdAnswer: Array(2).fill("<br>".repeat(1500)).join(sep) } })
    const splitBreaks = questionNode.querySelectorAll("[data-gin-result]")[1]
    assert.equal(splitBreaks.childNodes.length <= MAX_SANITIZED_NODES, true)
    assert.equal(splitBreaks.textContent.includes(TRUNCATION_NOTICE), true)

    setQuizAnswer([], { q1: { title: "q1", stdAnswer: Array(1101).fill("x").join(sep) } })
    const splitPlain = questionNode.querySelectorAll("[data-gin-result]")[1]
    assert.equal(splitPlain.childNodes.length <= MAX_SANITIZED_NODES, true)
    assert.equal(splitPlain.textContent, Array(200).fill("x").join(" / ") + TRUNCATION_NOTICE)
    const visits = document.createElement("div")
    const discarded = "<script></script>".repeat(MAX_SANITIZED_VISITS / 2)
    appendSafeHtml(visits, discarded + sep + discarded + "hidden", "stdAnswer")
    assert.equal(visits.textContent, " / " + TRUNCATION_NOTICE)
})
test("safeHtml: drops blocked subtrees and void controls in all three field modes", (t) => {
    const document = syntheticDocument(t, "")
    const containers = (
        "script style iframe frameset object applet noscript template svg math head title form button " +
        "select option textarea audio video canvas xmp noembed noframes"
    ).split(" ")
    const voids = "frame embed meta link base input source track".split(" ")
    for (const field of ["rich", "stdAnswer", "notice"]) {
        for (const tag of [...containers, ...voids]) {
            const result = document.createElement("div")
            const open = `<${tag} data-测试="yes" customflag>`
            const content =
                { head: "<title>title</title>", frameset: "<frame>" }[tag] ??
                '<a href="https://example.org/">fallback</a>'
            const body = voids.includes(tag) ? "" : `${content}</${tag}>`
            appendSafeHtml(result, open + body, field)
            assert.equal(result.childNodes.length, 0, field + " " + tag)
        }
    }
})
test("safeHtml: handles boolean attributes in any position, multiple bare attributes and tab/newline separators", (t) => {
    const document = syntheticDocument(t, '<div class="f-richEditorText j-richTxt f-fl"></div>')
    const hwHost = document.querySelector(".f-richEditorText")
    const formulaUrl = "https://img-ph-mirror.nosdn.127.net/Cxptzw7EDhgtW7Behc5l5g==/6619315085909904726.png"

    // Blocked subtrees must vanish regardless of attribute order, non-ASCII/custom attrs, slash spacing, or empty values
    for (const blocked of [
        '<iframe sandbox title="demo"><a href="https://example.org/">fallback</a></iframe>',
        '<iframe title="demo" sandbox><a href="https://example.org/">fallback</a></iframe>',
        '<iframe data-测试="yes" sandbox><a href="https://example.org/">fallback</a></iframe>',
        '<iframe data-测试><a href="https://example.org/">fallback</a></iframe>',
        '<iframe 测试="yes"><a href="https://example.org/">fallback</a></iframe>',
        '<iframe sandbox title=><a href="https://example.org/">fallback</a></iframe>',
        '<iframe // title=demo><a href="https://example.org/">fallback</a></iframe>',
        '<iframe allowfullscreen title="demo"><a href="https://example.org/">fallback</a></iframe>',
        '<iframe custombool title="demo"><a href="https://example.org/">fallback</a></iframe>',
        '<iframe / title="demo"><a href="https://example.org/">fallback</a></iframe>',
        '<script async type="text/javascript">console.log(1)</script>',
        '<script type="text/javascript" async>console.log(1)</script>',
        '<script async\ttype="text/javascript">console.log(1)</script>',
        '<script async\ntype="text/javascript">console.log(1)</script>',
        "<script async defer>console.log(1)</script>",
        '<input type="text" value="x">',
        "<input disabled>"
    ]) {
        setHomeworkAnswer({ 0: { answer: blocked } })
        const res = hwHost.querySelector("[data-gin-result]")
        assert.equal(res.querySelector("iframe, script, input, a"), null)
        assert.equal(res.textContent, "")
    }

    // Allowed elements keep permitted attributes regardless of boolean/empty attribute position
    for (const olSample of [
        '<ol reversed start="3"><li>first</li></ol>',
        '<ol start="3" reversed><li>first</li></ol>',
        '<ol reversed\tstart="3"><li>first</li></ol>'
    ]) {
        setHomeworkAnswer({ 0: { answer: olSample } })
        const res = hwHost.querySelector("[data-gin-result]")
        const ol = res.querySelector("ol")
        assert.ok(ol)
        assert.equal(ol.getAttribute("start"), "3")
        assert.equal(ol.querySelector("li").textContent, "first")
    }

    for (const imgSample of [
        `<img customflag src="${formulaUrl}" width="459" height="96">`,
        `<img ismap src="${formulaUrl}" width="459" height="96">`,
        `<img src="${formulaUrl}" width="459" height="96" ismap>`,
        `<img alt src="${formulaUrl}" width="459" height="96" />`,
        `<img src="${formulaUrl}" width="459" height="96" alt>`,
        `<img data-flag src="${formulaUrl}" width="459" height="96">`,
        `<img src="${formulaUrl}" width="459" height="96" data-flag>`,
        `<img crossorigin\tsrc="${formulaUrl}" width="459" height="96">`
    ]) {
        setHomeworkAnswer({ 0: { answer: imgSample } })
        const img = hwHost.querySelector("[data-gin-result] img")
        assert.ok(img)
        assert.equal(img.getAttribute("src"), formulaUrl)
        assert.equal(img.getAttribute("width"), "459")
        assert.equal(img.getAttribute("height"), "96")
        assert.equal(img.getAttribute("referrerpolicy"), "no-referrer")
    }
})
test("tool: synthetic cookie parser accepts final token, rejects missing/malformed token", () => {
    assert.equal(csrfFromCookie("other=x; NTESSTUDYSI=synthetic_1"), "synthetic_1")
    assert.equal(csrfFromCookie("NTESSTUDYSI=synthetic_2; other=x"), "synthetic_2")
    assert.throws(() => csrfFromCookie("other=synthetic"), /CSRF/)
    assert.throws(() => csrfFromCookie("NTESSTUDYSI=%0d%0a"), /CSRF/)
})
test("tool: bounded page wait and cancellation, no infinite polling", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 })
    const rejection = assert.rejects(
        waitFor(() => false, undefined, 10),
        /超时/
    )
    t.mock.timers.tick(101)
    await rejection
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(sleep(1000, controller.signal), /取消/)
    await assert.rejects(
        waitFor(() => true, controller.signal),
        /取消/
    )
})
