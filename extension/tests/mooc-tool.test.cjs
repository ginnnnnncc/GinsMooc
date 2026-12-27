/* eslint-env node, es2021 */
const test = require("node:test")
const assert = require("node:assert/strict")
const { parseHTML } = require("linkedom")
const {
    autoEvaluate,
    peerReviewFields,
    getUrlParam,
    getQuizQuestionKeys,
    hasPeerReviewSubmission,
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
    '<div class="u-homework-evaAction"><div class="bottombtnwrap"><button class="j-submitbtn"></button></div><div class="xlinfo" hidden>提交成功<button class="j-gotonext"></button></div></div>'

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
    const document = syntheticDocument(t, "<form>" + evaluation + actions + "</form>")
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
    const document = syntheticDocument(t, `<form>${evaluation}${actions}</form>`)
    const main = document.querySelector("form")
    const submissions = []
    const progress = []
    function bindReview(number) {
        main.dataset.paperId = String(number)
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
    const document = syntheticDocument(t, "<form>" + evaluation + actions + "</form>")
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
    const document = syntheticDocument(t, '<div class="u-questionItem f-richEditorText j-richTxt f-fl"></div>')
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
    deepHost.className = "u-questionItem f-richEditorText j-richTxt f-fl"
    const paper = document.createElement("div")
    paper.className = "j-homework-paper"
    paper.append(deepHost)
    document.body.append(paper)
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
    const document = syntheticDocument(t, '<div class="u-questionItem f-richEditorText j-richTxt f-fl"></div>')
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
    const document = syntheticDocument(t, '<div class="u-questionItem f-richEditorText j-richTxt f-fl"></div>')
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
        const sanitized = document.createElement("div")
        appendSafeHtml(sanitized, blocked, "rich")
        assert.equal(sanitized.querySelector("iframe, script, input, a"), null)
        assert.equal(sanitized.textContent, "")
        assert.equal(setHomeworkAnswer({ 0: { answer: blocked } }).matched, 0)
        assert.equal(hwHost.querySelector("[data-gin-result]"), null)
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

test("tool: preserve a second question mark, search precedence and unambiguous same-site cookie", (t) => {
    syntheticDocument(t, "")
    globalThis.location = new globalThis.URL("https://www.icourse163.org/learn/x?tid=2#/learn/quiz?src=a?b&id=42&tid=3")
    assert.equal(getUrlParam("id"), "42")
    assert.equal(getUrlParam("tid"), "2")
    assert.equal(csrfFromCookie("NTESSTUDYSI=%; NTESSTUDYSI=abc; NTESSTUDYSI=abc"), "abc")
    assert.throws(() => csrfFromCookie("NTESSTUDYSI=abc; NTESSTUDYSI=def"), /登录状态异常/)
})

test("mooc: collect and highlight identical exact visible IDs, retain results on zero hits", (t) => {
    const document = syntheticDocument(
        t,
        '<input id="op_x_4201234567890123"><input id="op_x_421234567890123"><input id="op_x_42junk1234567890123"><div hidden><input id="op_x_431234567890123"></div>'
    )
    assert.deepEqual(getQuizQuestionKeys().oidList, [420, 42])
    assert.deepEqual(setQuizAnswer([42, 43]), { matched: 1, total: 2 })
    assert.equal(document.querySelector("input.gin-answer").id, "op_x_421234567890123")
    assert.deepEqual(setQuizAnswer([]), { matched: 0, total: 0 })
    assert.deepEqual(setQuizAnswer([7]), { matched: 0, total: 1 })
    assert.equal(document.querySelectorAll(".gin-answer").length, 1)
})

test("mooc: a visible wrapping label exposes a CSS-hidden quiz input", (t) => {
    const document = syntheticDocument(
        t,
        '<label><input id="op_x_421234567890123" style="display:none">A</label>' +
            '<label hidden><input id="op_x_431234567890123" style="display:none">B</label>'
    )
    assert.deepEqual(getQuizQuestionKeys().oidList, [42])
    assert.deepEqual(setQuizAnswer([42, 43]), { matched: 1, total: 2 })
    assert.equal(document.querySelector("label input.gin-answer").id, "op_x_421234567890123")
})

test("mooc: homework prefers prompt editors and preserves the first editor fallback", (t) => {
    const editor = '<div class="f-richEditorText j-richTxt f-fl"></div>'
    const document = syntheticDocument(
        t,
        ["qaDescription", "j-title", "other"]
            .map((name) => `<div class="u-questionItem">${editor}<div class="${name}">${editor}</div></div>`)
            .join("")
    )
    assert.deepEqual(setHomeworkAnswer({ 0: { answer: "A" }, 1: { answer: "B" }, 2: { answer: "C" } }), {
        matched: 3,
        total: 3
    })
    assert.deepEqual(
        [...document.querySelectorAll(".j-richTxt")].map((node) => node.textContent),
        ["", "A", "", "B", "C", ""]
    )
})

test("mooc: subjective homework without question wrappers stays within the visible shell", (t) => {
    const editor = '<div class="f-richEditorText j-richTxt f-fl"></div>'
    const document = syntheticDocument(
        t,
        `${editor}<div hidden class="learnPageContentLeft">${editor}</div><div class="learn-assessment-shell">${editor}</div>`
    )
    assert.deepEqual(setHomeworkAnswer({ 0: { answer: "A" }, 1: { answer: "B" } }), { matched: 1, total: 2 })
    assert.equal(document.querySelector(".learn-assessment-shell [data-gin-result]").textContent, "A")
    assert.equal(document.querySelectorAll("[data-gin-result]").length, 1)
    document.querySelector(".learn-assessment-shell").remove()
    assert.deepEqual(setHomeworkAnswer({ 0: { answer: "C" } }), { matched: 1, total: 1 })
    assert.equal(document.querySelector("[data-gin-result]").textContent, "C")
})

test("mooc: homework uses only one visible paper and preserves normalized indexes", (t) => {
    const host = '<div class="f-richEditorText j-richTxt f-fl"></div>'
    const document = syntheticDocument(
        t,
        host +
            '<div class="j-homework-paper" hidden>' +
            host +
            '</div><div class="j-homework-paper">' +
            host +
            host +
            "</div>"
    )
    assert.deepEqual(setHomeworkAnswer({ 1: { answer: "ok" } }), { matched: 1, total: 1 })
    assert.equal(document.querySelectorAll(".f-richEditorText")[3].textContent, "ok")
    document.querySelector(".j-homework-paper").removeAttribute("hidden")
    assert.equal(setHomeworkAnswer({ 0: { answer: "ambiguous" } }).matched, 0)
    assert.equal(document.querySelectorAll("[data-gin-result]").length, 1)
})

const rubric =
    '<div class="u-questionItem u-analysisQuestion analysisMode"><div class="s"><label><input name="score" type="radio"></label><label id="top"><input name="score" type="radio"></label></div><input type="radio" name="unrelated"><textarea></textarea></div>'
test("mooc: hidden, disabled, incomplete or ambiguous reviews produce zero clicks or edits", async (t) => {
    const document = syntheticDocument(t, "")
    const wrap = (body) => '<form data-paper-id="1">' + body + "</form>"
    for (const html of [
        wrap(rubric.replace('id="top"', 'style="display:none"') + actions),
        wrap(rubric.replace('id="top"', 'aria-disabled="true"') + actions),
        wrap(rubric.replace('id="top"><input', 'id="top"><input hidden') + actions),
        wrap(rubric.replace('id="top"><input', 'id="top"><input aria-hidden="true"') + actions),
        wrap(rubric.replace('id="top"><input', 'id="top"><input class="f-dn"') + actions),
        wrap(rubric.replace('id="top"><input', 'id="top"><input disabled') + actions),
        wrap(rubric.replaceAll('type="radio"', 'type="text"') + actions),
        wrap(rubric.replace('class="s"', 'class="other"') + actions),
        wrap(rubric.replace("</textarea>", "</textarea><textarea>unrelated draft</textarea>") + actions),
        wrap(rubric) + wrap(actions),
        wrap('<div class="j-homework-paper">' + rubric + '</div><div class="j-homework-paper">' + actions + "</div>"),
        wrap(rubric + actions.replace('class="j-submitbtn"', 'class="j-submitbtn" form="other"')),
        wrap(rubric + actions + actions),
        wrap(rubric + actions) + wrap(evaluation),
        `<main><form>${rubric}</form>${actions}</main>`,
        `<main>${rubric}<form>${actions}</form></main>`,
        `<main><div class="j-homework-paper">${rubric}</div>${actions}</main>`,
        `<main>${rubric}${evaluation.replace("<textarea", '<textarea form="other"')}${actions}</main>`,
        `<main>${rubric}${actions.replace("<button", '<button form="other"')}</main>`,
        `<main>${rubric}${actions.replace("</button>", '</button><button class="j-submitbtn"></button>')}</main>`,
        `<main>${rubric}${actions.replace("提交成功", '<span class="xlinfo"></span>')}</main>`,
        rubric + actions
    ]) {
        document.body.innerHTML = html
        const drafts = () => [...document.querySelectorAll("textarea")].map((field) => field.value)
        const before = drafts()
        let clicks = 0
        document.body.onclick = () => clicks++
        assert.equal(hasPeerReviewSubmission(), false, html)
        await assert.rejects(
            batchEvaluate(1, () => assert.fail("no confirmations")),
            /无法确认/
        )
        assert.equal(clicks, 0)
        assert.deepEqual(drafts(), before)
    }
})

async function advanceReview(t, milliseconds = 1001) {
    t.mock.timers.tick(milliseconds)
    await new Promise((resolve) => setImmediate(resolve))
}

test("mooc: two NEJ questions in shared shells, hidden radios and reused nodes complete two of five", async (t) => {
    const question = (name) =>
        evaluation
            .replace('<div class="s">', '<p>学生甲的答案</p><div class="s">')
            .replace(
                '<div><input type="radio"></div>',
                `<label><input type="radio" name="${name}" style="display:none"></label>`
            )
    const document = syntheticDocument(
        t,
        `<div class="learnPageContentLeft"><div class="m-learnbox">${question("a")}${question(
            "b"
        )}</div>${actions}</div>`
    )
    const info = document.querySelector(".xlinfo")
    const next = info.querySelector(".j-gotonext")
    const counts = [],
        answers = []
    const radios = [...document.querySelectorAll("input")]
    const comments = [...document.querySelectorAll("textarea")]
    for (const radio of radios)
        radio.onclick = () => {
            radio.checked = true
        }
    document.querySelector(".j-submitbtn").onclick = () => {
        assert.ok(radios.every((radio) => radio.checked))
        assert.ok(comments.every((field) => field.value === "666"))
        answers.push(document.querySelector("p").textContent)
        info.replaceChildren(answers.length === 1 ? "作业已提交，点击继续下一份" : "您已完成1份互评")
        if (answers.length === 1) info.append(next)
        info.removeAttribute("hidden")
    }
    next.onclick = () => {
        info.setAttribute("hidden", "")
        for (const field of comments) field.value = ""
        for (const radio of radios) radio.checked = false
        for (const answer of document.querySelectorAll("p")) answer.textContent = "学生乙的答案"
    }
    assert.equal(hasPeerReviewSubmission(), true)
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 })
    const pending = batchEvaluate(5, (n, total) => counts.push([n, total]))
    await advanceReview(t)
    await advanceReview(t)
    assert.equal(await pending, 2)
    assert.deepEqual(answers, ["学生甲的答案", "学生乙的答案"])
    assert.deepEqual(counts, [
        [1, 5],
        [2, 5]
    ])
})

test("mooc: changed resources or question identities can distinguish replacement papers, repeats never resubmit", async (t) => {
    const document = syntheticDocument(t, '<main id="learn-main-content"></main>')
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 })
    for (const question of [
        (key) => evaluation.replace('<div class="s">', `<img src="/answer/${key}"><div class="s">`),
        (key) => evaluation.replace('<div class="s">', `<a href="/file/${key}">附件</a><div class="s">`),
        (key) => evaluation.replace("<input", `<input name="score-${key}"`),
        (key) => evaluation.replace("<div", `<div id="question-${key}"`)
    ]) {
        const submitted = [],
            counts = []
        const mount = (key) => {
            document.querySelector("main").innerHTML = question(key) + actions.replace("提交成功", "")
            installRadioActivation(document)
            document.querySelector(".j-submitbtn").onclick = () => {
                submitted.push(key)
                document.querySelector(".xlinfo").removeAttribute("hidden")
            }
            document.querySelector(".j-gotonext").onclick = () => mount(key === "A" ? "B" : "A")
        }
        mount("A")
        const rejected = assert.rejects(
            batchEvaluate(5, (n) => counts.push(n)),
            /无法确认已切换/
        )
        await advanceReview(t)
        await advanceReview(t)
        await advanceReview(t, 5001)
        await rejected
        assert.deepEqual(submitted, ["A", "B"])
        assert.deepEqual(counts, [1, 2])
        assert.equal(document.querySelector("textarea").value, "")
    }
})

test("mooc: same-node resets, duplicate content and missing or reused explicit IDs never trigger a second fill", async (t) => {
    const document = syntheticDocument(t, "")
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 })
    const question = evaluation.replace('<div class="s">', '<p>同一  答案</p><div hidden>old</div><div class="s">')
    for (const mode of ["reset", "replace", "emptied", "duplicate", "missing", "wrong key", "hidden ID", "outer ID"]) {
        document.body.innerHTML = `<div class="learn-assessment-shell">${question}${actions}</div>`
        const shell = document.body.firstElementChild
        if (["duplicate", "missing", "wrong key"].includes(mode)) shell.dataset.paperId = "A"
        if (mode === "emptied") document.querySelector("input").name = "same-group"
        if (mode === "outer ID") {
            shell.dataset.paperId = "A"
            shell.innerHTML = `<form>${question}${actions}</form>`
        }
        if (mode === "hidden ID")
            shell.insertAdjacentHTML("afterbegin", '<input type="hidden" name="paperId" value="A">')
        installRadioActivation(document)
        let submissions = 0,
            advances = 0
        document.querySelector(".j-submitbtn").onclick = () => {
            submissions++
            document.querySelector(".xlinfo").removeAttribute("hidden")
        }
        document.querySelector(".j-gotonext").onclick = () => {
            advances++
            if (mode === "replace") shell.innerHTML = question + actions
            document.querySelector(".xlinfo").setAttribute("hidden", "")
            document.querySelector("textarea").value = ""
            document.querySelector(".s").prepend("reset")
            document.querySelector("div[hidden]").textContent = "changed"
            document.querySelector("p").textContent = ["reset", "replace"].includes(mode) ? " 同一 答案 " : "不同答案"
            if (mode === "emptied") document.querySelector("p").textContent = ""
            if (mode === "missing" || mode === "wrong key") shell.removeAttribute("data-paper-id")
            if (mode === "wrong key") shell.dataset.submissionId = "B"
        }
        const rejected = assert.rejects(
            batchEvaluate(2, () => {}),
            /无法确认已切换/
        )
        await advanceReview(t)
        await advanceReview(t, 5001)
        await rejected
        assert.equal(submissions, 1, mode)
        assert.equal(advances, 1, mode)
        assert.equal(document.querySelector("textarea").value, "", mode)
    }
})

test("mooc: scoring never selects external radios, and a reset of the same paper cannot cause a second submit", async (t) => {
    const document = syntheticDocument(t, '<form data-paper-id="A">' + rubric + actions + "</form>")
    const clicks = [],
        counts = []
    for (const input of document.querySelectorAll("input"))
        input.onclick = () => {
            clicks.push(input.parentElement.id)
            input.checked = true
        }
    const info = document.querySelector(".xlinfo")
    document.querySelector(".j-submitbtn").onclick = () => {
        clicks.push("submit")
        info.removeAttribute("hidden")
    }
    document.querySelector(".j-gotonext").onclick = () => {
        clicks.push("next")
        info.setAttribute("hidden", "")
        document.querySelector("textarea").value = ""
    }
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 })
    const rejected = assert.rejects(
        batchEvaluate(2, (count) => counts.push(count)),
        /无法确认已切换/
    )
    t.mock.timers.tick(1001)
    await new Promise((resolve) => setImmediate(resolve))
    t.mock.timers.tick(5001)
    await rejected
    assert.deepEqual(clicks, ["top", "submit", "next"])
    assert.deepEqual(counts, [1])
})

test("mooc: validation prompts override a success marker and usable next button", async (t) => {
    const document = syntheticDocument(t, "")
    t.mock.timers.enable({ apis: ["setTimeout"] })
    for (const prompt of ["请先填写评语", "请给本题打分", "未评分", "评语不能为空", "提交失败"]) {
        document.body.innerHTML = `<div class="m-learnbox">${evaluation}${actions}</div>`
        installRadioActivation(document)
        const info = document.querySelector(".xlinfo")
        info.dataset.status = "success"
        info.prepend(prompt)
        document.querySelector(".j-submitbtn").onclick = () => info.removeAttribute("hidden")
        document.querySelector(".j-gotonext").onclick = () => assert.fail("must not advance")
        const rejected = assert.rejects(
            batchEvaluate(2, () => assert.fail("must not count")),
            /提交失败/
        )
        t.mock.timers.tick(1001)
        await rejected
    }
})

test("mooc: visible failure never counts or advances even alongside success text", async (t) => {
    const document = syntheticDocument(t, '<form data-paper-id="A">' + evaluation + actions + "</form>")
    installRadioActivation(document)
    const info = document.querySelector(".xlinfo")
    document.querySelector(".j-submitbtn").onclick = () => {
        info.prepend("提交失败，请重试")
        info.removeAttribute("hidden")
    }
    document.querySelector(".j-gotonext").onclick = () => assert.fail("must not advance")
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const rejected = assert.rejects(
        batchEvaluate(2, () => assert.fail("must not count")),
        /提交失败/
    )
    t.mock.timers.tick(1001)
    await rejected
})
test("mooc: standalone partial controls stay manual, cancellation stops prefilled submission", async (t) => {
    const document = syntheticDocument(t, "<form>" + evaluation + actions + "</form>")
    installRadioActivation(document)
    document.querySelector(".j-submitbtn").onclick = () => assert.fail("cancelled")
    const controller = new AbortController()
    const operation = batchEvaluate(1, () => {}, controller.signal)
    controller.abort()
    await assert.rejects(operation, /取消/)
    document.querySelector(".s").remove()
    assert.equal(peerReviewFields().comments.length, 1)
    assert.equal(peerReviewFields().scores.length, 0)
    assert.equal(hasPeerReviewSubmission(), false)
})

test("mooc: an unidentifiable next paper and a changed form stop before the wrong click", async (t) => {
    const document = syntheticDocument(t, "<form>" + evaluation + actions + "</form>")
    installRadioActivation(document)
    const clicks = []
    document.querySelector(".j-submitbtn").onclick = () => {
        clicks.push("submit")
        document.querySelector(".xlinfo").removeAttribute("hidden")
    }
    document.querySelector(".j-gotonext").onclick = () => assert.fail("unknown paper")
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const rejected = assert.rejects(
        batchEvaluate(2, (count) => clicks.push(count)),
        /下一份/
    )
    t.mock.timers.tick(1001)
    await rejected
    assert.deepEqual(clicks, ["submit", 1])
    document.querySelector(".xlinfo").setAttribute("hidden", "")
    const second = assert.rejects(
        batchEvaluate(1, () => assert.fail("changed form")),
        /变化/
    )
    document.querySelector("form").dataset.paperId = "changed"
    t.mock.timers.tick(1001)
    await second
    assert.deepEqual(clicks, ["submit", 1])
})

test("mooc: missing homework editors do not shift an answer into the next question", (t) => {
    const document = syntheticDocument(
        t,
        '<div class="j-homework-paper"><div class="u-questionItem"></div><div class="u-questionItem"><div class="f-richEditorText j-richTxt f-fl"></div></div></div>'
    )
    assert.deepEqual(setHomeworkAnswer({ 0: { answer: "first" }, 1: { answer: "second" } }), { matched: 1, total: 2 })
    assert.equal(document.querySelector("[data-gin-result]").textContent, "second")
})
