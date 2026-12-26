/* eslint-env node, es2021 */
const test = require("node:test")
const assert = require("node:assert/strict")
const { fixture, userscriptFixture, waitUntil } = require("./fixtures/dom.cjs")
const { Response, ReadableStream, TextEncoder, URL, URLSearchParams } = globalThis
const href = "https://www.icourse163.org/learn/fixture#/quiz?id=123456&tid=987654"
const malicious = '<img src="https://evil.invalid/pixel" onerror="evil()"><script>evil()</script>'
const quizHtml = `<div class="learnPageContentLeft"><input id="op_x_42abcdefghijklm"><div class="m-FillBlank examMode u-questionItem"><div class="j-richTxt">synthetic question</div></div></div>`
function service(url) {
    if (url.includes("/notice/")) return Response.json({ status: 200, data: { id: 1, content: malicious } })
    return Response.json({
        status: 200,
        data: { choiceAns: [42], completionAns: { "synthetic question": { title: malicious, stdAnswer: malicious } } }
    })
}

function registerMainSuite(prefix, createFixture) {
    test(`${prefix}: direct-open legacy quiz exposes button, zero requests until consent, safe notice/answer and retry`, async (t) => {
        const f = createFixture(quizHtml, href, service)
        t.after(() => f.close())
        if (f.styles) {
            assert.equal(f.styles.length >= 1, true)
            assert.match(f.styles[0], /#GinsMooc/)
            assert.equal("chrome" in f.context, false)
            assert.equal("browser" in f.context, false)
        }
        const answer = f.document.getElementById("GinsMooc-answer")
        assert.equal(answer.hidden, false)
        assert.equal(answer.disabled, true)
        assert.equal(f.requests.length, 0)
        f.execute()
        assert.equal(f.document.querySelectorAll("#GinsMooc").length, 1)
        f.click("GinsMooc-consent")
        await waitUntil(() => !answer.disabled)
        assert.match(f.document.getElementById("GinsMooc-notice").textContent, /<img/)
        assert.equal(f.document.querySelector("#GinsMooc img, #GinsMooc script"), null)
        f.click("GinsMooc-answer")
        await waitUntil(() => !answer.disabled)
        assert.match(f.document.getElementById("GinsMooc-status").textContent, /答案获取完成/)
        assert.equal(f.document.querySelector("input").classList.contains("gin-answer"), true)
        assert.equal(f.document.querySelector(".j-richTxt img, .j-richTxt script"), null)
        assert.equal(f.document.querySelectorAll("[data-gin-result]").length, 2)
        f.click("GinsMooc-answer")
        await waitUntil(() => !answer.disabled)
        assert.equal(f.document.querySelectorAll("[data-gin-result]").length, 2)
        for (const request of f.requests) {
            assert.equal(request.init.credentials, "omit")
            assert.equal(request.init.redirect, "error")
        }
        const body = f.requests.find((r) => r.init.method === "POST").init.body
        assert.equal(new URLSearchParams(body).get("oidList"), "[42]")
        assert.equal(new URLSearchParams(body).get("titleList"), '["synthetic question"]')
        f.click("GinsMooc-revoke")
        assert.equal(answer.disabled, true)
    })

    test(`${prefix}: HTTP/schema/network failures release button and allow subsequent success`, async (t) => {
        const steps = [
            { response: () => new Response("synthetic", { status: 503 }), pattern: /503/ },
            {
                response: () => Response.json({ status: 200, data: { choiceAns: ["not-an-id"] } }),
                pattern: /无效答案数据/
            },
            {
                response: () => Promise.reject(new Error("synthetic network failure")),
                pattern: /synthetic network failure|网络请求失败/
            }
        ]
        let step = 0
        const f = createFixture(quizHtml, href, (url) => {
            if (url.includes("/notice/")) return service(url)
            if (step < steps.length) return steps[step++].response()
            return service(url)
        })
        t.after(() => f.close())
        f.click("GinsMooc-consent")
        await waitUntil(() => !f.document.getElementById("GinsMooc-answer").disabled)
        for (const { pattern } of steps) {
            f.click("GinsMooc-answer")
            await waitUntil(() => !f.document.getElementById("GinsMooc-answer").disabled)
            assert.match(f.document.getElementById("GinsMooc-status").textContent, pattern)
        }
        f.click("GinsMooc-answer")
        await waitUntil(() => !f.document.getElementById("GinsMooc-answer").disabled)
        assert.match(f.document.getElementById("GinsMooc-status").textContent, /答案获取完成/)
    })

    test(`${prefix}: delayed new UI container and DOM replacement maintain one wrapper`, async (t) => {
        const f = createFixture("", href.replace("/learn/fixture", "/mooc/learn/fixture"), service)
        t.after(() => f.close())
        assert.equal(f.document.getElementById("GinsMooc"), null)
        const main = f.document.createElement("main")
        main.id = "learn-main-content"
        f.document.body.append(main)
        await waitUntil(() => f.document.getElementById("GinsMooc"))
        assert.equal(f.document.getElementById("GinsMooc").parentElement, main)
        const replacement = f.document.createElement("div")
        replacement.className = "learn-assessment-shell"
        main.replaceWith(replacement)
        await waitUntil(() => replacement.querySelector("#GinsMooc"))
        assert.equal(f.document.querySelectorAll("#GinsMooc").length, 1)
        assert.equal(f.requests.length, 0)
    })

    test(`${prefix}: navigation aborts pending answer and resets per-page consent`, async (t) => {
        let signal
        const f = createFixture(quizHtml, href, (url, init) =>
            url.includes("/notice/")
                ? service(url)
                : new Promise((_, reject) => {
                      signal = init.signal
                      signal.addEventListener("abort", () => reject(new Error("synthetic cancelled")))
                  })
        )
        t.after(() => f.close())
        f.click("GinsMooc-consent")
        await waitUntil(() => !f.document.getElementById("GinsMooc-answer").disabled)
        f.click("GinsMooc-answer")
        await waitUntil(() => signal)
        f.navigate(href.replace("123456", "123457"))
        await waitUntil(() => signal.aborted)
        assert.equal(f.document.getElementById("GinsMooc-consent").hidden, false)
        assert.equal(f.document.getElementById("GinsMooc-answer").disabled, true)
        assert.match(f.document.getElementById("GinsMooc-status").textContent, /导航/)
    })

    const sseTitle =
        prefix === "main"
            ? "prepared course uses background SSE progress, cancellation and retry"
            : "prepared course uses SSE progress, cancellation and retry"
    test(`${prefix}: ${sseTitle}`, async (t) => {
        let cancelCount = 0
        const f = createFixture(
            '<div class="learnPageContentLeft"><div class="j-prepare prepare"></div></div>',
            href,
            (url) => {
                if (url.includes("/notice/")) return service(url)
                if (url.includes("/test/")) return Response.json({ status: 200, data: { existing: false } })
                return new Response(
                    new ReadableStream({
                        start(c) {
                            c.enqueue(new TextEncoder().encode('data: {"total":2,"finished":1}\n\n'))
                        },
                        cancel() {
                            cancelCount++
                        }
                    }),
                    { headers: { "content-type": "text/event-stream" } }
                )
            }
        )
        t.after(() => f.close())
        f.click("GinsMooc-consent")
        await waitUntil(() => f.document.getElementById("GinsMooc-status").textContent.includes("50%"))
        f.click("GinsMooc-cancel")
        await waitUntil(() => cancelCount === 1)
        assert.equal(f.document.getElementById("GinsMooc-check").disabled, false)
        f.click("GinsMooc-check")
        await waitUntil(() => f.requests.filter((r) => r.url.includes("/refresh/")).length === 2)
        f.navigate(href.replace("123456", "123457"))
        await waitUntil(() => cancelCount === 2)
    })

    test(`${prefix}/newExam: synthetic CSRF stays on exact same-site RPC, only identifiers reach third party`, async (t) => {
        const f = createFixture(
            '<div id="app"><form></form><div class="ant-checkbox-group"><div>synthetic choice</div></div></div>',
            "https://www.icourse163.org/newExam.html?aid=12&eid=34",
            (url) => {
                if (url.includes("/notice/")) return service(url)
                if (url.includes(".rpc"))
                    return Response.json({ code: 0, result: { tid: 99, questions: [{ optionDtos: [{ id: 42 }] }] } })
                return Response.json({ status: 200, data: { choiceAns: [42] } })
            }
        )
        t.after(() => f.close())
        f.document.cookie = "other=synthetic; NTESSTUDYSI=syntheticToken"
        f.click("GinsMooc-consent")
        await waitUntil(() => !f.document.getElementById("GinsMooc-answer").disabled)
        f.click("GinsMooc-answer")
        await waitUntil(() => !f.document.getElementById("GinsMooc-answer").disabled)
        assert.match(f.document.getElementById("GinsMooc-status").textContent, /答案获取完成/)
        const rpc = f.requests.find((r) => r.url.includes(".rpc"))
        assert.equal(new URL(rpc.url).origin, "https://www.icourse163.org")
        assert.equal(new URL(rpc.url).searchParams.get("csrfKey"), "syntheticToken")
        assert.equal(rpc.init.credentials, "same-origin")
        for (const request of f.requests.filter((r) => new URL(r.url).hostname === "ginnnnnn.top"))
            assert.equal(JSON.stringify(request).includes("syntheticToken"), false)
        if (f.gmRequests) {
            assert.equal(
                f.gmRequests.some((r) => r.url.includes(".rpc")),
                false
            )
            assert.equal(
                f.gmRequests.every((r) => new URL(r.url).hostname === "ginnnnnn.top" && r.anonymous === true),
                true
            )
        }
        assert.equal(f.document.querySelector(".ant-checkbox-group>div").classList.contains("gin-answer-item"), true)
    })

    test(`${prefix}/newExam: absent synthetic cookie is explicit error, button not stuck and no RPC`, async (t) => {
        const f = createFixture(
            '<div id="app"><form></form></div>',
            "https://www.icourse163.org/newExam.html?aid=12&eid=34",
            service
        )
        t.after(() => f.close())
        f.document.cookie = ""
        f.click("GinsMooc-consent")
        await waitUntil(() => !f.document.getElementById("GinsMooc-answer").disabled)
        f.click("GinsMooc-answer")
        await waitUntil(() => !f.document.getElementById("GinsMooc-answer").disabled)
        assert.match(f.document.getElementById("GinsMooc-status").textContent, /CSRF/)
        assert.equal(
            f.requests.some((r) => r.url.includes(".rpc")),
            false
        )
    })

    test(`${prefix}: batch mutual evaluation requires confirmation and sends no real/synthetic submission when declined`, (t) => {
        const f = createFixture(
            '<div class="learnPageContentLeft"><div class="u-questionItem u-analysisQuestion analysisMode"><textarea></textarea></div><div class="u-homework-evaAction"><div class="bottombtnwrap"><button class="j-submitbtn"></button></div><div class="xlinfo" hidden></div></div></div>',
            href,
            service
        )
        t.after(() => f.close())
        let confirmations = 0
        let submitClicks = 0
        const submitButton = f.document.querySelector(".j-submitbtn")
        const originalSubmitClick = submitButton.click ? submitButton.click.bind(submitButton) : undefined
        submitButton.addEventListener("click", () => {
            submitClicks++
        })
        submitButton.click = (...args) => {
            submitClicks++
            return originalSubmitClick ? originalSubmitClick(...args) : undefined
        }
        f.window.confirm = () => {
            confirmations++
            return false
        }
        f.click("GinsMooc-batch")
        assert.equal(confirmations, 1)
        assert.equal(submitClicks, 0)
        assert.equal(f.document.querySelector("textarea").value, "")
        assert.equal(f.document.getElementById("GinsMooc-batch").disabled, false)
        assert.equal(f.requests.length, 0)
    })

    test(`${prefix}: peer review mounts beside a standalone form and offers independent score and comment actions`, async (t) => {
        const f = createFixture(
            `<form><div class="u-questionItem u-analysisQuestion analysisMode">
            <div class="s"><label><input type="radio" name="score"></label><label><input id="top-score" type="radio" name="score"></label></div>
            <textarea>My draft</textarea>
        </div></form>`,
            href.replace("/learn/fixture#/quiz", "/mooc/learn/fixture#/hw"),
            service
        )
        t.after(() => f.close())
        const score = f.document.getElementById("top-score")
        const comment = f.document.querySelector("textarea")
        score.onclick = () => {
            score.checked = true
        }
        f.click("GinsMooc-score")
        await waitUntil(() => !f.document.getElementById("GinsMooc-score").disabled)
        assert.equal(score.checked, true)
        assert.equal(comment.value, "My draft")
        score.checked = false
        f.click("GinsMooc-comment")
        await waitUntil(() => !f.document.getElementById("GinsMooc-comment").disabled)
        assert.equal(score.checked, false)
        assert.equal(comment.value, "666")
        assert.equal(f.requests.length, 0)
        assert.equal(f.document.getElementById("GinsMooc-batch").hidden, true)
    })

    test(`${prefix}: pushState requires new consent before the route poll can run`, async (t) => {
        const f = createFixture(quizHtml, href, service)
        t.after(() => f.close())
        f.click("GinsMooc-consent")
        await waitUntil(() => !f.document.getElementById("GinsMooc-answer").disabled)
        const before = f.requests.length
        f.pushState(href.replace("123456", "123457"))
        f.click("GinsMooc-answer")
        await waitUntil(() => f.document.getElementById("GinsMooc-status").textContent.includes("请先同意"))
        assert.equal(f.document.getElementById("GinsMooc-answer").disabled, true)
        assert.equal(f.requests.length, before, "a new URL must not reuse consent for any third-party request")
        assert.match(f.document.getElementById("GinsMooc-status").textContent, /同意/)
    })

    test(`${prefix}/newExam: pushState rejects before reading the same-site paper`, async (t) => {
        const f = createFixture(
            '<div id="app"><form></form></div>',
            "https://www.icourse163.org/newExam.html?aid=12&eid=34",
            service
        )
        t.after(() => f.close())
        f.document.cookie = "NTESSTUDYSI=syntheticToken"
        f.click("GinsMooc-consent")
        await waitUntil(() => !f.document.getElementById("GinsMooc-answer").disabled)
        const before = f.requests.length
        f.pushState("https://www.icourse163.org/newExam.html?aid=56&eid=78")
        f.click("GinsMooc-answer")
        await waitUntil(() => f.document.getElementById("GinsMooc-status").textContent.includes("请先同意"))
        assert.equal(f.document.getElementById("GinsMooc-answer").disabled, true)
        assert.equal(f.requests.length, before, "neither the authenticated RPC nor a third-party query may start")
        assert.match(f.document.getElementById("GinsMooc-status").textContent, /同意/)
    })

    test(`${prefix}: silent SSE is cancelled by the pushState route-watch fallback`, async (t) => {
        let cancelled = 0
        const f = createFixture(
            '<div class="learnPageContentLeft"><div class="j-prepare prepare"></div></div>',
            href,
            (url) => {
                if (url.includes("/notice/")) return service(url)
                if (url.includes("/test/")) return Response.json({ status: 200, data: { existing: false } })
                return new Response(
                    new ReadableStream({
                        start(controller) {
                            controller.enqueue(new TextEncoder().encode('data: {"total":2,"finished":1}\n\n'))
                        },
                        cancel() {
                            cancelled++
                        }
                    }),
                    { headers: { "content-type": "text/event-stream" } }
                )
            }
        )
        t.after(() => f.close())
        f.click("GinsMooc-consent")
        await waitUntil(() => f.document.getElementById("GinsMooc-status").textContent.includes("50%"))
        f.pushState(href.replace("123456", "123457"))
        await waitUntil(() => cancelled === 1, 1500)
        assert.equal(f.document.getElementById("GinsMooc-consent").hidden, false)
        assert.equal(f.document.getElementById("GinsMooc-check").disabled, true)
    })
}

registerMainSuite("main", fixture)
registerMainSuite("userscript/main", userscriptFixture)
